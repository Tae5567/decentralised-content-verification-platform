// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {
    AccessControlDefaultAdminRules
} from "@openzeppelin/contracts/access/extensions/AccessControlDefaultAdminRules.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {IPublishingRegistry} from "./interfaces/IPublishingRegistry.sol";

/// @title PublishingRegistry
/// @author VeriPress
/// @notice On-chain registry that records who owns a piece of content, where it lives
///         on IPFS, and when each version was published. Histories are append-only:
///         a version, once written, can never be edited or deleted.
///
/// @dev Access model
///      - DEFAULT_ADMIN_ROLE : manages roles (2-step transfer with a delay, via
///                             AccessControlDefaultAdminRules), toggles open publishing.
///      - PUBLISHER_ROLE     : may create publications (unless open publishing is on).
///                             Revoking it also blocks that account from publishing new versions.
///      - MODERATOR_ROLE     : may retract any publication (e.g. legal takedown).
///      - PAUSER_ROLE        : emergency stop for all state-changing publication functions.
///      Per publication:
///      - owner   : publishes versions, manages editors, transfers ownership (2-step), retracts.
///      - editors : may publish new versions.
///
///      Integrity model
///      - `contentHash` is the SHA-256 of the raw content bytes. Each hash may be registered
///        once, globally, so the registry also acts as a proof-of-first-publication index.
contract PublishingRegistry is IPublishingRegistry, AccessControlDefaultAdminRules, Pausable {
    bytes32 public constant PUBLISHER_ROLE = keccak256("PUBLISHER_ROLE");
    bytes32 public constant MODERATOR_ROLE = keccak256("MODERATOR_ROLE");
    bytes32 public constant PAUSER_ROLE = keccak256("PAUSER_ROLE");

    /// @notice Upper bound on CID length; CIDv0 is 46 chars, CIDv1 base32 ~59-62.
    uint256 public constant MAX_CID_LENGTH = 128;

    /// @notice When true, any account may create publications without PUBLISHER_ROLE.
    bool public openPublishing;

    uint256 private _publicationCount;

    mapping(uint256 publicationId => Publication) private _publications;
    mapping(uint256 publicationId => mapping(uint32 version => Version)) private _versions;
    mapping(uint256 publicationId => mapping(address account => bool)) private _editors;
    mapping(bytes32 contentHash => ContentRef) private _contentIndex;

    /*//////////////////////////////////////////////////////////////
                               MODIFIERS
    //////////////////////////////////////////////////////////////*/

    // Modifier bodies live in internal functions so they are not inlined at every use site.

    modifier onlyPublisher() {
        _checkPublisher();
        _;
    }

    modifier exists(uint256 publicationId) {
        _checkExists(publicationId);
        _;
    }

    modifier onlyPublicationOwner(uint256 publicationId) {
        _checkPublicationOwner(publicationId);
        _;
    }

    modifier notRetracted(uint256 publicationId) {
        _checkNotRetracted(publicationId);
        _;
    }

    function _checkPublisher() internal view {
        if (!canPublish(msg.sender)) revert NotPublisher(msg.sender);
    }

    function _checkExists(uint256 publicationId) internal view {
        if (_publications[publicationId].owner == address(0)) revert PublicationNotFound(publicationId);
    }

    function _checkPublicationOwner(uint256 publicationId) internal view {
        if (_publications[publicationId].owner != msg.sender) revert NotPublicationOwner(publicationId, msg.sender);
    }

    function _checkNotRetracted(uint256 publicationId) internal view {
        if (_publications[publicationId].retracted) revert PublicationIsRetracted(publicationId);
    }

    /*//////////////////////////////////////////////////////////////
                              CONSTRUCTOR
    //////////////////////////////////////////////////////////////*/

    /// @param initialAdmin     Receives DEFAULT_ADMIN_ROLE plus every operational role.
    /// @param adminDelay       Seconds an admin handover must wait (AccessControlDefaultAdminRules).
    /// @param openPublishing_  Whether anyone may publish from day one.
    constructor(address initialAdmin, uint48 adminDelay, bool openPublishing_)
        AccessControlDefaultAdminRules(adminDelay, initialAdmin)
    {
        _grantRole(PUBLISHER_ROLE, initialAdmin);
        _grantRole(MODERATOR_ROLE, initialAdmin);
        _grantRole(PAUSER_ROLE, initialAdmin);
        openPublishing = openPublishing_;
        emit OpenPublishingSet(openPublishing_);
    }

    /*//////////////////////////////////////////////////////////////
                           PUBLICATION WRITES
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IPublishingRegistry
    function createPublication(bytes32 contentHash, string calldata contentCid, string calldata metadataCid)
        external
        whenNotPaused
        onlyPublisher
        returns (uint256 publicationId)
    {
        publicationId = ++_publicationCount;

        _publications[publicationId] = Publication({
            owner: msg.sender,
            createdAt: uint64(block.timestamp),
            versionCount: 0,
            pendingOwner: address(0),
            retracted: false
        });

        emit PublicationCreated(publicationId, msg.sender);
        _appendVersion(publicationId, contentHash, contentCid, metadataCid);
    }

    /// @inheritdoc IPublishingRegistry
    function publishVersion(
        uint256 publicationId,
        bytes32 contentHash,
        string calldata contentCid,
        string calldata metadataCid
    ) external whenNotPaused onlyPublisher exists(publicationId) notRetracted(publicationId) returns (uint32) {
        Publication storage pub = _publications[publicationId];
        if (pub.owner != msg.sender && !_editors[publicationId][msg.sender]) {
            revert NotAuthorizedForPublication(publicationId, msg.sender);
        }
        return _appendVersion(publicationId, contentHash, contentCid, metadataCid);
    }

    /// @inheritdoc IPublishingRegistry
    function setEditor(uint256 publicationId, address editor, bool allowed)
        external
        whenNotPaused
        exists(publicationId)
        onlyPublicationOwner(publicationId)
        notRetracted(publicationId)
    {
        if (editor == address(0) || editor == msg.sender) revert InvalidAddress();
        _editors[publicationId][editor] = allowed;
        emit EditorUpdated(publicationId, editor, allowed);
    }

    /// @inheritdoc IPublishingRegistry
    /// @dev Passing address(0) cancels a pending transfer.
    function transferPublicationOwnership(uint256 publicationId, address newOwner)
        external
        whenNotPaused
        exists(publicationId)
        onlyPublicationOwner(publicationId)
        notRetracted(publicationId)
    {
        if (newOwner == msg.sender) revert InvalidAddress();
        _publications[publicationId].pendingOwner = newOwner;
        emit OwnershipTransferStarted(publicationId, msg.sender, newOwner);
    }

    /// @inheritdoc IPublishingRegistry
    function acceptPublicationOwnership(uint256 publicationId)
        external
        whenNotPaused
        exists(publicationId)
        notRetracted(publicationId)
    {
        Publication storage pub = _publications[publicationId];
        if (pub.pendingOwner != msg.sender) revert NotPendingOwner(publicationId, msg.sender);

        address previous = pub.owner;
        pub.owner = msg.sender;
        pub.pendingOwner = address(0);
        // The new owner should not also sit in the editor list.
        if (_editors[publicationId][msg.sender]) {
            _editors[publicationId][msg.sender] = false;
            emit EditorUpdated(publicationId, msg.sender, false);
        }
        emit OwnershipTransferred(publicationId, previous, msg.sender);
    }

    /// @inheritdoc IPublishingRegistry
    /// @dev Retraction is final. History stays readable (it is a public record), but no
    ///      further versions, editors or transfers are accepted.
    function retractPublication(uint256 publicationId, string calldata reason)
        external
        whenNotPaused
        exists(publicationId)
        notRetracted(publicationId)
    {
        Publication storage pub = _publications[publicationId];
        if (pub.owner != msg.sender && !hasRole(MODERATOR_ROLE, msg.sender)) {
            revert NotAuthorizedForPublication(publicationId, msg.sender);
        }
        if (bytes(reason).length == 0) revert EmptyReason();
        pub.retracted = true;
        pub.pendingOwner = address(0);
        emit PublicationRetracted(publicationId, msg.sender, reason);
    }

    /*//////////////////////////////////////////////////////////////
                              ADMIN WRITES
    //////////////////////////////////////////////////////////////*/

    function setOpenPublishing(bool enabled) external onlyRole(DEFAULT_ADMIN_ROLE) {
        openPublishing = enabled;
        emit OpenPublishingSet(enabled);
    }

    function pause() external onlyRole(PAUSER_ROLE) {
        _pause();
    }

    function unpause() external onlyRole(PAUSER_ROLE) {
        _unpause();
    }

    /*//////////////////////////////////////////////////////////////
                                 VIEWS
    //////////////////////////////////////////////////////////////*/

    /// @inheritdoc IPublishingRegistry
    function totalPublications() external view returns (uint256) {
        return _publicationCount;
    }

    /// @inheritdoc IPublishingRegistry
    function getPublication(uint256 publicationId) external view exists(publicationId) returns (Publication memory) {
        return _publications[publicationId];
    }

    /// @inheritdoc IPublishingRegistry
    function getVersion(uint256 publicationId, uint32 version)
        public
        view
        exists(publicationId)
        returns (Version memory)
    {
        if (version == 0 || version > _publications[publicationId].versionCount) {
            revert VersionNotFound(publicationId, version);
        }
        return _versions[publicationId][version];
    }

    /// @inheritdoc IPublishingRegistry
    function getLatestVersion(uint256 publicationId)
        external
        view
        exists(publicationId)
        returns (uint32 version, Version memory data)
    {
        version = _publications[publicationId].versionCount;
        data = _versions[publicationId][version];
    }

    /// @inheritdoc IPublishingRegistry
    /// @dev Unbounded loop: intended for off-chain calls. Contracts should use getVersion.
    function getVersionHistory(uint256 publicationId)
        external
        view
        exists(publicationId)
        returns (Version[] memory history)
    {
        uint32 count = _publications[publicationId].versionCount;
        history = new Version[](count);
        for (uint32 i = 0; i < count; ++i) {
            history[i] = _versions[publicationId][i + 1];
        }
    }

    /// @inheritdoc IPublishingRegistry
    function findByHash(bytes32 contentHash) external view returns (bool found, ContentRef memory ref) {
        ref = _contentIndex[contentHash];
        found = ref.publicationId != 0;
    }

    /// @inheritdoc IPublishingRegistry
    function verify(uint256 publicationId, uint32 version, bytes32 contentHash) external view returns (bool) {
        if (version == 0 || version > _publications[publicationId].versionCount) return false;
        return _versions[publicationId][version].contentHash == contentHash;
    }

    /// @inheritdoc IPublishingRegistry
    function isEditor(uint256 publicationId, address account) external view returns (bool) {
        return _editors[publicationId][account];
    }

    /// @inheritdoc IPublishingRegistry
    function canPublish(address account) public view returns (bool) {
        return openPublishing || hasRole(PUBLISHER_ROLE, account);
    }

    /*//////////////////////////////////////////////////////////////
                                INTERNAL
    //////////////////////////////////////////////////////////////*/

    function _appendVersion(
        uint256 publicationId,
        bytes32 contentHash,
        string calldata contentCid,
        string calldata metadataCid
    ) private returns (uint32 version) {
        if (contentHash == bytes32(0)) revert InvalidContentHash();
        _validateCid(contentCid, false);
        _validateCid(metadataCid, true);

        ContentRef storage existing = _contentIndex[contentHash];
        if (existing.publicationId != 0) {
            revert ContentAlreadyRegistered(contentHash, existing.publicationId, existing.version);
        }

        Publication storage pub = _publications[publicationId];
        version = ++pub.versionCount;

        _versions[publicationId][version] = Version({
            contentHash: contentHash,
            publisher: msg.sender,
            timestamp: uint64(block.timestamp),
            contentCid: contentCid,
            metadataCid: metadataCid
        });
        _contentIndex[contentHash] = ContentRef({publicationId: publicationId, version: version});

        emit VersionPublished(
            publicationId, version, contentHash, msg.sender, contentCid, metadataCid, uint64(block.timestamp)
        );
    }

    function _validateCid(string calldata cid, bool allowEmpty) private pure {
        uint256 len = bytes(cid).length;
        if (len == 0 ? !allowEmpty : len > MAX_CID_LENGTH) revert InvalidCid();
    }
}
