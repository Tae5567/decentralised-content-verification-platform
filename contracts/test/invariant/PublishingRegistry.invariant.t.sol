// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {StdInvariant} from "forge-std/StdInvariant.sol";
import {PublishingRegistry} from "../../src/PublishingRegistry.sol";
import {IPublishingRegistry} from "../../src/interfaces/IPublishingRegistry.sol";

/// @notice Drives the registry through random sequences of valid-ish actions and
///         keeps a ghost copy of the expected history.
contract RegistryHandler is Test {
    PublishingRegistry public immutable registry;
    address[] public actors;

    // Ghost state
    uint256 public ghostVersionsPublished;
    mapping(uint256 id => bytes32[] hashes) internal _ghostHistory;
    mapping(uint256 id => bool) public ghostRetracted;
    bytes32[] public allHashes;
    bool public ghostDuplicateAccepted;
    uint256 private _nonce;

    constructor(PublishingRegistry registry_, address[] memory actors_) {
        registry = registry_;
        actors = actors_;
    }

    function ghostHistory(uint256 id) external view returns (bytes32[] memory) {
        return _ghostHistory[id];
    }

    function allHashesLength() external view returns (uint256) {
        return allHashes.length;
    }

    function _actor(uint256 seed) internal view returns (address) {
        return actors[seed % actors.length];
    }

    function _nextHash() internal returns (bytes32) {
        return keccak256(abi.encode("content", ++_nonce));
    }

    function create(uint256 actorSeed) external {
        address who = _actor(actorSeed);
        bytes32 h = _nextHash();
        vm.prank(who);
        uint256 id = registry.createPublication(h, "bafkreiexample", "");
        _ghostHistory[id].push(h);
        allHashes.push(h);
        ghostVersionsPublished++;
    }

    function publish(uint256 actorSeed, uint256 idSeed) external {
        uint256 total = registry.totalPublications();
        if (total == 0) return;
        uint256 id = bound(idSeed, 1, total);
        address who = _actor(actorSeed);
        bytes32 h = _nextHash();

        vm.prank(who);
        try registry.publishVersion(id, h, "bafkreiexample2", "") {
            _ghostHistory[id].push(h);
            allHashes.push(h);
            ghostVersionsPublished++;
        } catch {}
    }

    function addEditor(uint256 ownerSeed, uint256 editorSeed, uint256 idSeed) external {
        uint256 total = registry.totalPublications();
        if (total == 0) return;
        uint256 id = bound(idSeed, 1, total);
        vm.prank(_actor(ownerSeed));
        try registry.setEditor(id, _actor(editorSeed), true) {} catch {}
    }

    function retract(uint256 actorSeed, uint256 idSeed) external {
        uint256 total = registry.totalPublications();
        if (total == 0) return;
        uint256 id = bound(idSeed, 1, total);
        vm.prank(_actor(actorSeed));
        try registry.retractPublication(id, "invariant") {
            ghostRetracted[id] = true;
        } catch {}
    }

    function republishDuplicate(uint256 actorSeed, uint256 idSeed, uint256 hashSeed) external {
        uint256 total = registry.totalPublications();
        if (total == 0 || allHashes.length == 0) return;
        uint256 id = bound(idSeed, 1, total);
        bytes32 h = allHashes[hashSeed % allHashes.length];
        vm.prank(_actor(actorSeed));
        // Must always fail: hashes are globally unique
        try registry.publishVersion(id, h, "bafkreiexample3", "") {
            ghostDuplicateAccepted = true;
        } catch {}
    }
}

contract PublishingRegistryInvariantTest is StdInvariant, Test {
    PublishingRegistry internal registry;
    RegistryHandler internal handler;

    function setUp() public {
        address admin = makeAddr("admin");
        registry = new PublishingRegistry(admin, 1 days, true);

        address[] memory actors = new address[](4);
        actors[0] = makeAddr("a0");
        actors[1] = makeAddr("a1");
        actors[2] = makeAddr("a2");
        actors[3] = admin; // admin is also a moderator

        handler = new RegistryHandler(registry, actors);
        targetContract(address(handler));
    }

    /// Sum of all versionCounts equals the number of successful publishes.
    function invariant_VersionCountsMatchGhost() public view {
        uint256 sum;
        uint256 total = registry.totalPublications();
        for (uint256 id = 1; id <= total; ++id) {
            sum += registry.getPublication(id).versionCount;
        }
        assertEq(sum, handler.ghostVersionsPublished());
    }

    /// Stored history is exactly the ghost history: append-only and never rewritten.
    function invariant_HistoryIsImmutable() public view {
        uint256 total = registry.totalPublications();
        for (uint256 id = 1; id <= total; ++id) {
            bytes32[] memory expected = handler.ghostHistory(id);
            IPublishingRegistry.Version[] memory actual = registry.getVersionHistory(id);
            assertEq(actual.length, expected.length);
            for (uint256 i = 0; i < expected.length; ++i) {
                assertEq(actual[i].contentHash, expected[i]);
            }
        }
    }

    /// Every registered hash resolves to the publication/version that stores it.
    function invariant_ContentIndexConsistent() public view {
        uint256 n = handler.allHashesLength();
        for (uint256 i = 0; i < n; ++i) {
            bytes32 h = handler.allHashes(i);
            (bool found, IPublishingRegistry.ContentRef memory ref) = registry.findByHash(h);
            assertTrue(found);
            assertTrue(registry.verify(ref.publicationId, ref.version, h));
        }
    }

    /// A content hash can never be registered twice.
    function invariant_NoDuplicateHashes() public view {
        assertFalse(handler.ghostDuplicateAccepted());
    }

    /// Retraction flag mirrors ghost state, and every publication has an owner.
    function invariant_RetractionAndOwnership() public view {
        uint256 total = registry.totalPublications();
        for (uint256 id = 1; id <= total; ++id) {
            IPublishingRegistry.Publication memory p = registry.getPublication(id);
            assertEq(p.retracted, handler.ghostRetracted(id));
            assertTrue(p.owner != address(0));
            assertGe(p.versionCount, 1);
        }
    }
}
