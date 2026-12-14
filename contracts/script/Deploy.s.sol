// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console2} from "forge-std/Script.sol";
import {PublishingRegistry} from "../src/PublishingRegistry.sol";

/// @notice Deploys PublishingRegistry and writes deployments/<chainId>.json,
///         which the SDK, indexer and web app read.
///

contract Deploy is Script {
    function run() external returns (PublishingRegistry registry) {
        address admin = vm.envOr("ADMIN_ADDRESS", address(0));
        uint48 delay = uint48(vm.envOr("ADMIN_DELAY", uint256(1 days)));
        bool open = vm.envOr("OPEN_PUBLISHING", true);

        vm.startBroadcast();
        if (admin == address(0)) admin = msg.sender;
        registry = new PublishingRegistry(admin, delay, open);
        vm.stopBroadcast();

        console2.log("PublishingRegistry:", address(registry));
        console2.log("Admin:             ", admin);
        console2.log("Open publishing:   ", open);

        string memory key = "deployment";
        vm.serializeAddress(key, "address", address(registry));
        vm.serializeAddress(key, "admin", admin);
        vm.serializeUint(key, "chainId", block.chainid);
        vm.serializeUint(key, "startBlock", block.number);
        string memory json = vm.serializeBool(key, "openPublishing", open);
        vm.writeJson(json, string.concat("./deployments/", vm.toString(block.chainid), ".json"));
    }
}
