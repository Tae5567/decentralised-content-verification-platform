// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {BaseTest} from "./BaseTest.sol";
import {IPublishingRegistry} from "../src/interfaces/IPublishingRegistry.sol";

contract PublishingRegistryFuzzTest is BaseTest {
    /// Any non-zero hash with a valid CID can be registered once and found again.
    function testFuzz_CreateThenFind(bytes32 hash, uint8 cidLen) public {
        vm.assume(hash != bytes32(0));
        cidLen = uint8(bound(cidLen, 1, 128));
        string memory cid = string(new bytes(cidLen));

        vm.prank(alice);
        uint256 id = registry.createPublication(hash, cid, "");

        (bool found, IPublishingRegistry.ContentRef memory ref) = registry.findByHash(hash);
        assertTrue(found);
        assertEq(ref.publicationId, id);
        assertEq(ref.version, 1);
        assertTrue(registry.verify(id, 1, hash));
    }

    /// Verification of the wrong hash is always false.
    function testFuzz_VerifyRejectsOtherHashes(bytes32 registered, bytes32 other) public {
        vm.assume(registered != bytes32(0) && registered != other);
        uint256 id = _create(alice, registered);
        assertFalse(registry.verify(id, 1, other));
    }

    /// N versions → versionCount == N and history preserves order and publishers.
    function testFuzz_VersionHistoryOrder(uint8 n, uint256 seed) public {
        n = uint8(bound(n, 1, 40));
        uint256 id = _create(alice, keccak256(abi.encode(seed, uint256(0))));

        vm.prank(alice);
        registry.setEditor(id, bob, true);

        for (uint256 i = 1; i < n; ++i) {
            address who = i % 2 == 0 ? alice : bob;
            vm.warp(block.timestamp + 1);
            vm.prank(who);
            uint32 v = registry.publishVersion(id, keccak256(abi.encode(seed, i)), CID_2, "");
            assertEq(v, i + 1);
        }

        IPublishingRegistry.Version[] memory h = registry.getVersionHistory(id);
        assertEq(h.length, n);
        for (uint256 i = 0; i < n; ++i) {
            assertEq(h[i].contentHash, keccak256(abi.encode(seed, i)));
            if (i > 0) assertGe(h[i].timestamp, h[i - 1].timestamp);
        }
    }

    /// Accounts without a role can never create when the registry is curated.
    function testFuzz_UnauthorizedCannotCreate(address caller, bytes32 hash) public {
        vm.assume(!registry.hasRole(registry.PUBLISHER_ROLE(), caller));
        vm.assume(hash != bytes32(0));
        vm.prank(caller);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotPublisher.selector, caller));
        registry.createPublication(hash, CID_1, "");
    }

    /// Only owner/editors may extend a history.
    function testFuzz_StrangersCannotPublishVersion(address stranger) public {
        uint256 id = _create(alice, HASH_1);
        vm.assume(stranger != alice);
        vm.prank(admin);
        registry.setOpenPublishing(true); // remove role gating so only per-publication ACL applies

        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(IPublishingRegistry.NotAuthorizedForPublication.selector, id, stranger));
        registry.publishVersion(id, HASH_2, CID_2, "");
    }
}
