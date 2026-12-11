// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title IPublishingRegistry
/// @notice Interface for VeriPress: an on-chain registry of content ownership,
///         IPFS identifiers and append-only publication histories.
interface IPublishingRegistry {
    /*//////////////////////////////////////////////////////////////
                                 TYPES
    //////////////////////////////////////////////////////////////*/

    /// @dev Packed into two storage slots.
    struct Publication {
        address owner; //        slot 0 (20 bytes)
        uint64 createdAt; //     slot 0 (8 bytes)
        uint32 versionCount; //  slot 0 (4 bytes)
        address pendingOwner; // slot 1 (20 bytes)
        bool retracted; //       slot 1 (1 byte)
    }

    /// @notice One immutable entry in a publication's history.
    /// @param contentHash SHA-256 digest of the raw content bytes.
    /// @param publisher   Account that published this version (owner or editor).
    /// @param timestamp   Block timestamp at publication.
    /// @param contentCid  IPFS CID of the content itself.
    /// @param metadataCid IPFS CID of the JSON manifest (title, mime type, ...). May be empty.
    struct Version {
        bytes32 contentHash;
        address publisher;
        uint64 timestamp;
        string contentCid;
        string metadataCid;
    }

    /// @notice Where a given content hash was first registered.
    struct ContentRef {
        uint256 publicationId;
        uint32 version;
    }

    /*//////////////////////////////////////////////////////////////
                                 EVENTS
    //////////////////////////////////////////////////////////////*/

    event PublicationCreated(uint256 indexed publicationId, address indexed owner);

    event VersionPublished(
        uint256 indexed publicationId,
        uint32 indexed version,
        bytes32 indexed contentHash,
        address publisher,
        string contentCid,
        string metadataCid,
        uint64 timestamp
    );

    event EditorUpdated(uint256 indexed publicationId, address indexed editor, bool allowed);
    event OwnershipTransferStarted(uint256 indexed publicationId, address indexed from, address indexed to);
    event OwnershipTransferred(uint256 indexed publicationId, address indexed from, address indexed to);
    event PublicationRetracted(uint256 indexed publicationId, address indexed by, string reason);
    event OpenPublishingSet(bool enabled);

    /*//////////////////////////////////////////////////////////////
                                 ERRORS
    //////////////////////////////////////////////////////////////*/

    error NotPublisher(address account);
    error NotPublicationOwner(uint256 publicationId, address account);
    error NotAuthorizedForPublication(uint256 publicationId, address account);
    error NotPendingOwner(uint256 publicationId, address account);
    error PublicationNotFound(uint256 publicationId);
    error VersionNotFound(uint256 publicationId, uint32 version);
    error PublicationIsRetracted(uint256 publicationId);
    error ContentAlreadyRegistered(bytes32 contentHash, uint256 publicationId, uint32 version);
    error InvalidContentHash();
    error InvalidCid();
    error InvalidAddress();
    error EmptyReason();

    /*//////////////////////////////////////////////////////////////
                              WRITE FUNCTIONS
    //////////////////////////////////////////////////////////////*/

    function createPublication(bytes32 contentHash, string calldata contentCid, string calldata metadataCid)
        external
        returns (uint256 publicationId);

    function publishVersion(
        uint256 publicationId,
        bytes32 contentHash,
        string calldata contentCid,
        string calldata metadataCid
    ) external returns (uint32 version);

    function setEditor(uint256 publicationId, address editor, bool allowed) external;
    function transferPublicationOwnership(uint256 publicationId, address newOwner) external;
    function acceptPublicationOwnership(uint256 publicationId) external;
    function retractPublication(uint256 publicationId, string calldata reason) external;

    /*//////////////////////////////////////////////////////////////
                              VIEW FUNCTIONS
    //////////////////////////////////////////////////////////////*/

    function totalPublications() external view returns (uint256);
    function getPublication(uint256 publicationId) external view returns (Publication memory);
    function getVersion(uint256 publicationId, uint32 version) external view returns (Version memory);
    function getLatestVersion(uint256 publicationId) external view returns (uint32 version, Version memory data);
    function getVersionHistory(uint256 publicationId) external view returns (Version[] memory);
    function findByHash(bytes32 contentHash) external view returns (bool found, ContentRef memory ref);
    function verify(uint256 publicationId, uint32 version, bytes32 contentHash) external view returns (bool);
    function isEditor(uint256 publicationId, address account) external view returns (bool);
    function canPublish(address account) external view returns (bool);
}
