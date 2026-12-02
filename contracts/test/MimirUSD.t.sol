// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {MimirUSD} from "../MimirUSD.sol";
import {MimirLog} from "../MimirLog.sol";

interface Vm {
    function warp(uint256) external;
    function prank(address) external;
    function addr(uint256) external returns (address);
    function sign(uint256, bytes32) external returns (uint8, bytes32, bytes32);
    function expectRevert(bytes4) external;
    function expectRevert(bytes calldata) external;
}

/** mUSD's faucet and EIP-3009 transfer (the x402 path), and MimirLog's writer gate. Dependency-free. */
contract MimirUSDTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    MimirUSD usd;
    MimirLog log;
    uint256 constant ALICE_KEY = 0xA11CE;
    address alice;
    address bob = address(0xB0B);

    function setUp() public {
        vm.warp(1_000_000);
        usd = new MimirUSD();
        log = new MimirLog();
        alice = vm.addr(ALICE_KEY);
    }

    function _authDigest(address from, address to, uint256 value, uint256 before, bytes32 nonce) internal view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(usd.TRANSFER_WITH_AUTHORIZATION_TYPEHASH(), from, to, value, uint256(0), before, nonce)
        );
        return keccak256(abi.encodePacked("\x19\x01", usd.DOMAIN_SEPARATOR(), structHash));
    }

    function test_dripOncePerCooldown() public {
        vm.prank(alice);
        usd.drip();
        require(usd.balanceOf(alice) == 100e6, "drip amount");
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MimirUSD.DripTooSoon.selector, uint256(1_000_000 + 1 days)));
        usd.drip();
        vm.warp(1_000_000 + 1 days);
        vm.prank(alice);
        usd.drip();
        require(usd.balanceOf(alice) == 200e6, "second drip");
    }

    function test_transferWithAuthorization() public {
        usd.mint(alice, 5e6);
        bytes32 nonce = keccak256("n1");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ALICE_KEY, _authDigest(alice, bob, 2e6, 1_000_100, nonce));
        usd.transferWithAuthorization(alice, bob, 2e6, 0, 1_000_100, nonce, abi.encodePacked(r, s, v));
        require(usd.balanceOf(bob) == 2e6 && usd.balanceOf(alice) == 3e6, "moved");
        vm.expectRevert(MimirUSD.AuthorizationAlreadyUsed.selector);
        usd.transferWithAuthorization(alice, bob, 2e6, 0, 1_000_100, nonce, v, r, s);
    }

    function test_authorizationRejectsWrongSignerAndExpiry() public {
        usd.mint(alice, 5e6);
        bytes32 nonce = keccak256("n2");
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, _authDigest(alice, bob, 1e6, 1_000_100, nonce));
        vm.expectRevert(MimirUSD.InvalidSignature.selector);
        usd.transferWithAuthorization(alice, bob, 1e6, 0, 1_000_100, nonce, v, r, s);
        (v, r, s) = vm.sign(ALICE_KEY, _authDigest(alice, bob, 1e6, 1_000_100, nonce));
        vm.warp(1_000_100);
        vm.expectRevert(MimirUSD.Expired.selector);
        usd.transferWithAuthorization(alice, bob, 1e6, 0, 1_000_100, nonce, v, r, s);
    }

    function test_onlyOwnerMints() public {
        vm.prank(alice);
        vm.expectRevert(MimirUSD.NotOwner.selector);
        usd.mint(alice, 1);
    }

    function test_logWritersOnly() public {
        require(log.post(0, "{\"v\":1}") == 1, "first seq");
        require(log.post(0, "{\"v\":1}") == 2, "second seq");
        require(log.post(2, "{}") == 1, "topics count apart");
        vm.prank(alice);
        vm.expectRevert(MimirLog.NotWriter.selector);
        log.post(0, "spam");
        vm.expectRevert(MimirLog.BadTopic.selector);
        log.post(3, "x");
        log.setWriter(alice, true);
        vm.prank(alice);
        require(log.post(1, "ok") == 1, "allowed writer");
    }
}
