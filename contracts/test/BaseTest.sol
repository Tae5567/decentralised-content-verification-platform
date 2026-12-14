// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {PublishingRegistry} from "../src/PublishingRegistry.sol";
import {IPublishingRegistry} from "../src/interfaces/IPublishingRegistry.sol";

abstract contract BaseTest is Test {
    PublishingRegistry internal registry;

    address internal admin = makeAddr("admin");
    address internal alice = makeAddr("alice"); //   publisher
    address internal bob = makeAddr("bob"); //       publisher, used as editor
    address internal carol = makeAddr("carol"); //   no role
    address internal mod = makeAddr("moderator");

    uint48 internal constant ADMIN_DELAY = 2 days;

    string internal constant CID_1 = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
    string internal constant CID_2 = "bafkreidivzimqfqtoqxkrpge6bjyhlvxqs3rhe73owtmdulaxr5do5in7u";
    string internal constant META_1 = "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
    string internal constant META_2 = "bafkreiaxfdhgdqwmwwbjj4mwz3i44lgt7ofabcolxu2wdkqylkcdjoq3hi";

    // Not `constant`: sha256 is a precompile call, and a constant would be re-evaluated
    // at every use site - which would consume a pending vm.prank.
    bytes32 internal HASH_1;
    bytes32 internal HASH_2;
    bytes32 internal HASH_3;

    function setUp() public virtual {
        vm.warp(1_700_000_000);
        HASH_1 = sha256("Hello, VeriPress v1");
        HASH_2 = sha256("Hello, VeriPress v2");
        HASH_3 = sha256("Hello, VeriPress v3");
        registry = new PublishingRegistry(admin, ADMIN_DELAY, false);

        vm.startPrank(admin);
        registry.grantRole(registry.PUBLISHER_ROLE(), alice);
        registry.grantRole(registry.PUBLISHER_ROLE(), bob);
        registry.grantRole(registry.MODERATOR_ROLE(), mod);
        vm.stopPrank();
    }

    function _create(address who, bytes32 hash) internal returns (uint256 id) {
        vm.prank(who);
        id = registry.createPublication(hash, CID_1, META_1);
    }
}
