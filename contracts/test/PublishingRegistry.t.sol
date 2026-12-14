// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "./BaseTest.sol";
import {IPublishingRegistry} from "../src/interfaces/IPublishingRegistry.sol";
import {PublishingRegistry} from "../src/PublishingRegistry.sol";
import {IAccessControl} from "@openzeppelin/contracts/access/IAccessControl.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

contract PublishingRegistryTest is BaseTest {
    /*//////////////////////////////////////////////////////////////
                              DEPLOYMENT
    //////////////////////////////////////////////////////////////*/

    function test_Constructor_GrantsAllRolesToAdmin() public view {
        assertTrue(registry.hasRole(registry.DEFAULT_ADMIN_ROLE(), admin));
        assertTrue(registry.hasRole(registry.PUBLISHER_ROLE(), admin));
        assertTrue(registry.hasRole(registry.MODERATOR_ROLE(), admin));
        assertTrue(registry.hasRole(registry.PAUSER_ROLE(), admin));
        assertEq(registry.defaultAdmin(), admin);
        assertEq(registry.defaultAdminDelay(), ADMIN_DELAY);
        assertFalse(registry.openPublishing());
        assertEq(registry.totalPublications(), 0);
    }

    function test_Constructor_EmitsOpenPublishingSet() public {
        vm.expectEmit(false, false, false, true);
        emit IPublishingRegistry.OpenPublishingSet(true);
        new PublishingRegistry(admin, ADMIN_DELAY, true);
    }

    /*//////////////////////////////////////////////////////////////
                           CREATE PUBLICATION
    //////////////////////////////////////////////////////////////*/

    function test_Create_StoresPublicationAndFirstVersion() public {
        vm.expectEmit(true, true, false, false);
        emit IPublishingRegistry.PublicationCreated(1, alice);
        vm.expectEmit(true, true, true, true);
        emit IPublishingRegistry.VersionPublished(1, 1, HASH_1, alice, CID_1, META_1, uint64(block.timestamp));

        uint256 id = _create(alice, HASH_1);

        assertEq(id, 1);
        assertEq(registry.totalPublications(), 1);

        IPublishingRegistry.Publication memory p = registry.getPublication(id);
        assertEq(p.owner, alice);
        assertEq(p.createdAt, block.timestamp);
        assertEq(p.versionCount, 1);
        assertEq(p.pendingOwner, address(0));
        assertFalse(p.retracted);

        IPublishingRegistry.Version memory v = registry.getVersion(id, 1);
        assertEq(v.contentHash, HASH_1);
        assertEq(v.publisher, alice);
        assertEq(v.timestamp, block.timestamp);
        assertEq(v.contentCid, CID_1);
        assertEq(v.metadataCid, META_1);
    }

    function test_Create_IdsIncrement() public {
        assertEq(_create(alice, HASH_1), 1);
        assertEq(_create(bob, HASH_2), 2);
        assertEq(registry.totalPublications(), 2);
    }

    function test_Create_AllowsEmptyMetadataCid() public {
        vm.prank(alice);
        uint256 id = registry.createPublication(HASH_1, CID_1, "");
        assertEq(registry.getVersion(id, 1).metadataCid, "");
    }

    function test_Create_RevertsWhen_CallerLacksPublisherRole() public {
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotPublisher.selector, carol));
        registry.createPublication(HASH_1, CID_1, META_1);
    }

    function test_Create_SucceedsWithoutRole_WhenOpenPublishing() public {
        vm.prank(admin);
        registry.setOpenPublishing(true);
        uint256 id = _create(carol, HASH_1);
        assertEq(registry.getPublication(id).owner, carol);
    }

    function test_Create_RevertsWhen_HashIsZero() public {
        vm.prank(alice);
        vm.expectRevert(IPublishingRegistry.InvalidContentHash.selector);
        registry.createPublication(bytes32(0), CID_1, META_1);
    }

    function test_Create_RevertsWhen_ContentCidEmpty() public {
        vm.prank(alice);
        vm.expectRevert(IPublishingRegistry.InvalidCid.selector);
        registry.createPublication(HASH_1, "", META_1);
    }

    function test_Create_RevertsWhen_CidTooLong() public {
        string memory longCid = string(new bytes(129));
        vm.startPrank(alice);
        vm.expectRevert(IPublishingRegistry.InvalidCid.selector);
        registry.createPublication(HASH_1, longCid, META_1);
        vm.expectRevert(IPublishingRegistry.InvalidCid.selector);
        registry.createPublication(HASH_1, CID_1, longCid);
        vm.stopPrank();
    }

    function test_Create_AcceptsCidAtMaxLength() public {
        string memory maxCid = string(new bytes(128));
        vm.prank(alice);
        registry.createPublication(HASH_1, maxCid, maxCid);
    }

    function test_Create_RevertsWhen_ContentAlreadyRegistered() public {
        _create(alice, HASH_1);
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(IPublishingRegistry.ContentAlreadyRegistered.selector, HASH_1, uint256(1), uint32(1))
        );
        registry.createPublication(HASH_1, CID_2, META_2);
    }

    function test_Create_RevertsWhen_Paused() public {
        vm.prank(admin);
        registry.pause();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.createPublication(HASH_1, CID_1, META_1);
    }

    /*//////////////////////////////////////////////////////////////
                            PUBLISH VERSION
    //////////////////////////////////////////////////////////////*/

    function test_PublishVersion_ByOwner() public {
        uint256 id = _create(alice, HASH_1);
        vm.warp(block.timestamp + 1 days);

        vm.expectEmit(true, true, true, true);
        emit IPublishingRegistry.VersionPublished(id, 2, HASH_2, alice, CID_2, META_2, uint64(block.timestamp));
        vm.prank(alice);
        uint32 version = registry.publishVersion(id, HASH_2, CID_2, META_2);

        assertEq(version, 2);
        assertEq(registry.getPublication(id).versionCount, 2);
        (uint32 latest, IPublishingRegistry.Version memory v) = registry.getLatestVersion(id);
        assertEq(latest, 2);
        assertEq(v.contentHash, HASH_2);
        assertEq(v.timestamp, block.timestamp);
        // v1 untouched
        assertEq(registry.getVersion(id, 1).contentHash, HASH_1);
    }

    function test_PublishVersion_ByEditor() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(alice);
        registry.setEditor(id, bob, true);

        vm.prank(bob);
        registry.publishVersion(id, HASH_2, CID_2, META_2);
        assertEq(registry.getVersion(id, 2).publisher, bob);
    }

    function test_PublishVersion_RevertsWhen_NotOwnerOrEditor() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(bob); // has PUBLISHER_ROLE but not on this publication
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotAuthorizedForPublication.selector, id, bob));
        registry.publishVersion(id, HASH_2, CID_2, META_2);
    }

    function test_PublishVersion_RevertsWhen_EditorRemoved() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(alice);
        registry.setEditor(id, bob, true);
        registry.setEditor(id, bob, false);
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotAuthorizedForPublication.selector, id, bob));
        registry.publishVersion(id, HASH_2, CID_2, META_2);
    }

    function test_PublishVersion_RevertsWhen_OwnerPublisherRoleRevoked() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(admin);
        registry.revokeRole(registry.PUBLISHER_ROLE(), alice);
        vm.stopPrank();

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotPublisher.selector, alice));
        registry.publishVersion(id, HASH_2, CID_2, META_2);
    }

    function test_PublishVersion_RevertsWhen_PublicationMissing() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationNotFound.selector, 42));
        registry.publishVersion(42, HASH_2, CID_2, META_2);
    }

    function test_PublishVersion_RevertsWhen_Retracted() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(alice);
        registry.retractPublication(id, "superseded");
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationIsRetracted.selector, id));
        registry.publishVersion(id, HASH_2, CID_2, META_2);
        vm.stopPrank();
    }

    function test_PublishVersion_RevertsWhen_DuplicateOfEarlierVersion() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(alice);
        vm.expectRevert(
            abi.encodeWithSelector(IPublishingRegistry.ContentAlreadyRegistered.selector, HASH_1, id, uint32(1))
        );
        registry.publishVersion(id, HASH_1, CID_2, META_2);
    }

    function test_PublishVersion_RevertsWhen_Paused() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(admin);
        registry.pause();
        vm.prank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.publishVersion(id, HASH_2, CID_2, META_2);
    }

    /*//////////////////////////////////////////////////////////////
                                 EDITORS
    //////////////////////////////////////////////////////////////*/

    function test_SetEditor_EmitsAndStores() public {
        uint256 id = _create(alice, HASH_1);
        vm.expectEmit(true, true, false, true);
        emit IPublishingRegistry.EditorUpdated(id, bob, true);
        vm.prank(alice);
        registry.setEditor(id, bob, true);
        assertTrue(registry.isEditor(id, bob));
    }

    function test_SetEditor_RevertsWhen_NotOwner() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotPublicationOwner.selector, id, bob));
        registry.setEditor(id, carol, true);
    }

    function test_SetEditor_RevertsWhen_ZeroOrSelf() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(alice);
        vm.expectRevert(IPublishingRegistry.InvalidAddress.selector);
        registry.setEditor(id, address(0), true);
        vm.expectRevert(IPublishingRegistry.InvalidAddress.selector);
        registry.setEditor(id, alice, true);
        vm.stopPrank();
    }

    function test_SetEditor_RevertsWhen_Missing() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationNotFound.selector, 7));
        registry.setEditor(7, bob, true);
    }

    function test_EditorWithoutPublisherRole_CannotPublishWhenCurated() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(alice);
        registry.setEditor(id, carol, true);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotPublisher.selector, carol));
        registry.publishVersion(id, HASH_2, CID_2, META_2);
    }

    /*//////////////////////////////////////////////////////////////
                           OWNERSHIP TRANSFER
    //////////////////////////////////////////////////////////////*/

    function test_Transfer_TwoStep() public {
        uint256 id = _create(alice, HASH_1);

        vm.expectEmit(true, true, true, false);
        emit IPublishingRegistry.OwnershipTransferStarted(id, alice, bob);
        vm.prank(alice);
        registry.transferPublicationOwnership(id, bob);

        // Ownership has not moved yet
        assertEq(registry.getPublication(id).owner, alice);
        assertEq(registry.getPublication(id).pendingOwner, bob);

        vm.expectEmit(true, true, true, false);
        emit IPublishingRegistry.OwnershipTransferred(id, alice, bob);
        vm.prank(bob);
        registry.acceptPublicationOwnership(id);

        IPublishingRegistry.Publication memory p = registry.getPublication(id);
        assertEq(p.owner, bob);
        assertEq(p.pendingOwner, address(0));

        // Old owner lost control
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotPublicationOwner.selector, id, alice));
        registry.setEditor(id, carol, true);
    }

    function test_Transfer_ClearsEditorFlagOfNewOwner() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(alice);
        registry.setEditor(id, bob, true);
        registry.transferPublicationOwnership(id, bob);
        vm.stopPrank();

        vm.expectEmit(true, true, false, true);
        emit IPublishingRegistry.EditorUpdated(id, bob, false);
        vm.prank(bob);
        registry.acceptPublicationOwnership(id);
        assertFalse(registry.isEditor(id, bob));
    }

    function test_Transfer_CanBeCancelled() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(alice);
        registry.transferPublicationOwnership(id, bob);
        registry.transferPublicationOwnership(id, address(0));
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotPendingOwner.selector, id, bob));
        registry.acceptPublicationOwnership(id);
    }

    function test_Transfer_RevertsWhen_ToSelf() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(alice);
        vm.expectRevert(IPublishingRegistry.InvalidAddress.selector);
        registry.transferPublicationOwnership(id, alice);
    }

    function test_Transfer_RevertsWhen_NotOwner() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotPublicationOwner.selector, id, carol));
        registry.transferPublicationOwnership(id, carol);
    }

    function test_Accept_RevertsWhen_WrongAccount() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(alice);
        registry.transferPublicationOwnership(id, bob);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotPendingOwner.selector, id, carol));
        registry.acceptPublicationOwnership(id);
    }

    function test_Accept_RevertsWhen_RetractedAfterProposal() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(alice);
        registry.transferPublicationOwnership(id, bob);
        registry.retractPublication(id, "withdrawn");
        vm.stopPrank();
        assertEq(registry.getPublication(id).pendingOwner, address(0));

        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationIsRetracted.selector, id));
        registry.acceptPublicationOwnership(id);
    }

    /*//////////////////////////////////////////////////////////////
                               RETRACTION
    //////////////////////////////////////////////////////////////*/

    function test_Retract_ByOwner() public {
        uint256 id = _create(alice, HASH_1);
        vm.expectEmit(true, true, false, true);
        emit IPublishingRegistry.PublicationRetracted(id, alice, "factual error");
        vm.prank(alice);
        registry.retractPublication(id, "factual error");
        assertTrue(registry.getPublication(id).retracted);
        // History remains readable and verifiable
        assertTrue(registry.verify(id, 1, HASH_1));
    }

    function test_Retract_ByModerator() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(mod);
        registry.retractPublication(id, "DMCA takedown #123");
        assertTrue(registry.getPublication(id).retracted);
    }

    function test_Retract_RevertsWhen_Unauthorized() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(carol);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotAuthorizedForPublication.selector, id, carol));
        registry.retractPublication(id, "nope");
    }

    function test_Retract_RevertsWhen_EmptyReason() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(alice);
        vm.expectRevert(IPublishingRegistry.EmptyReason.selector);
        registry.retractPublication(id, "");
    }

    function test_Retract_RevertsWhen_AlreadyRetracted() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(alice);
        registry.retractPublication(id, "once");
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationIsRetracted.selector, id));
        registry.retractPublication(id, "twice");
        vm.stopPrank();
    }

    function test_Retract_BlocksEditorAndTransferChanges() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(alice);
        registry.retractPublication(id, "gone");
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationIsRetracted.selector, id));
        registry.setEditor(id, bob, true);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationIsRetracted.selector, id));
        registry.transferPublicationOwnership(id, bob);
        vm.stopPrank();
    }

    function test_Retract_ContentHashStaysReserved() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(alice);
        registry.retractPublication(id, "gone");
        vm.prank(bob);
        vm.expectRevert(
            abi.encodeWithSelector(IPublishingRegistry.ContentAlreadyRegistered.selector, HASH_1, id, uint32(1))
        );
        registry.createPublication(HASH_1, CID_1, META_1);
    }

    /*//////////////////////////////////////////////////////////////
                             ADMIN & PAUSE
    //////////////////////////////////////////////////////////////*/

    function test_SetOpenPublishing_OnlyAdmin() public {
        bytes32 role = registry.DEFAULT_ADMIN_ROLE();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, role));
        registry.setOpenPublishing(true);

        vm.expectEmit(false, false, false, true);
        emit IPublishingRegistry.OpenPublishingSet(true);
        vm.prank(admin);
        registry.setOpenPublishing(true);
        assertTrue(registry.canPublish(carol));
    }

    function test_Pause_OnlyPauser() public {
        bytes32 role = registry.PAUSER_ROLE();
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(IAccessControl.AccessControlUnauthorizedAccount.selector, alice, role));
        registry.pause();
    }

    function test_Unpause_RestoresWrites() public {
        vm.startPrank(admin);
        registry.pause();
        assertTrue(registry.paused());
        registry.unpause();
        vm.stopPrank();
        _create(alice, HASH_1);
    }

    function test_Pause_BlocksAllPublicationWrites() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(alice);
        registry.transferPublicationOwnership(id, bob);
        vm.prank(admin);
        registry.pause();

        vm.startPrank(alice);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.setEditor(id, bob, true);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.transferPublicationOwnership(id, carol);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.retractPublication(id, "x");
        vm.stopPrank();

        vm.prank(bob);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        registry.acceptPublicationOwnership(id);
    }

    function test_AdminTransfer_RequiresDelay() public {
        vm.prank(admin);
        registry.beginDefaultAdminTransfer(alice);

        vm.prank(alice);
        vm.expectRevert(); // AccessControlEnforcedDefaultAdminDelay
        registry.acceptDefaultAdminTransfer();

        vm.warp(block.timestamp + ADMIN_DELAY + 1);
        vm.prank(alice);
        registry.acceptDefaultAdminTransfer();
        assertEq(registry.defaultAdmin(), alice);
    }

    /*//////////////////////////////////////////////////////////////
                                  VIEWS
    //////////////////////////////////////////////////////////////*/

    function test_FindByHash() public {
        uint256 id = _create(alice, HASH_1);
        vm.prank(alice);
        registry.publishVersion(id, HASH_2, CID_2, META_2);

        (bool found, IPublishingRegistry.ContentRef memory ref) = registry.findByHash(HASH_2);
        assertTrue(found);
        assertEq(ref.publicationId, id);
        assertEq(ref.version, 2);

        (found, ref) = registry.findByHash(HASH_3);
        assertFalse(found);
        assertEq(ref.publicationId, 0);
    }

    function test_Verify() public {
        uint256 id = _create(alice, HASH_1);
        assertTrue(registry.verify(id, 1, HASH_1));
        assertFalse(registry.verify(id, 1, HASH_2)); // wrong hash
        assertFalse(registry.verify(id, 0, HASH_1)); // version 0 does not exist
        assertFalse(registry.verify(id, 2, HASH_1)); // future version
        assertFalse(registry.verify(99, 1, HASH_1)); // unknown publication
    }

    function test_GetVersionHistory_ReturnsOrderedVersions() public {
        uint256 id = _create(alice, HASH_1);
        vm.startPrank(alice);
        registry.publishVersion(id, HASH_2, CID_2, META_2);
        registry.publishVersion(id, HASH_3, CID_1, "");
        vm.stopPrank();

        IPublishingRegistry.Version[] memory h = registry.getVersionHistory(id);
        assertEq(h.length, 3);
        assertEq(h[0].contentHash, HASH_1);
        assertEq(h[1].contentHash, HASH_2);
        assertEq(h[2].contentHash, HASH_3);
    }

    function test_GetVersion_RevertsWhen_OutOfRange() public {
        uint256 id = _create(alice, HASH_1);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.VersionNotFound.selector, id, uint32(0)));
        registry.getVersion(id, 0);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.VersionNotFound.selector, id, uint32(2)));
        registry.getVersion(id, 2);
    }

    function test_Views_RevertWhen_PublicationMissing() public {
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationNotFound.selector, 1));
        registry.getPublication(1);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationNotFound.selector, 1));
        registry.getLatestVersion(1);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationNotFound.selector, 1));
        registry.getVersionHistory(1);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.PublicationNotFound.selector, 1));
        registry.getVersion(1, 1);
    }

    function test_SupportsAccessControlInterface() public view {
        assertTrue(registry.supportsInterface(type(IAccessControl).interfaceId));
    }
}
