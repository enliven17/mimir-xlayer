// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {MimirTapeGate} from "../MimirTapeGate.sol";

interface Vm {
    function prank(address) external;
    function expectRevert(bytes4) external;
}

/// The netlist taped out on X Layer, evaluated gate by gate (TAP-02): signals 0/1 constants, 2..6 inputs, then NANDs.
contract NetlistProcessor {
    bytes public netlist = hex"000000040000050000000700000700000008000006000000090000090000000200000a0000000300000a0000000b00000b0000000c00000c";
    bool public broken;

    function setBroken(bool b) external {
        broken = b;
    }

    function eval(uint256, bytes calldata inputs) external view returns (bytes memory) {
        require(!broken, "broken");
        uint8 inBits = inputs.length > 0 ? uint8(inputs[0]) : 0;
        bool[15] memory s;
        s[1] = true;
        for (uint256 i = 0; i < 5; i++) s[2 + i] = (inBits >> i) & 1 == 1;
        bytes memory nl = netlist;
        uint256 sig = 7;
        for (uint256 p = 0; p + 7 <= nl.length; p += 7) {
            uint256 a = (uint256(uint8(nl[p + 1])) << 16) | (uint256(uint8(nl[p + 2])) << 8) | uint8(nl[p + 3]);
            uint256 b = (uint256(uint8(nl[p + 4])) << 16) | (uint256(uint8(nl[p + 5])) << 8) | uint8(nl[p + 6]);
            s[sig++] = !(s[a] && s[b]);
        }
        uint8 out = (s[13] ? 1 : 0) | (s[14] ? 2 : 0);
        return abi.encodePacked(out);
    }
}

contract RecordingPool {
    uint256 public id;
    uint8 public outcome;
    uint256 public cutoff;

    function resolveWithCutoff(uint256 _id, uint8 _outcome, string calldata, bytes32, uint256 _cutoff) external {
        id = _id;
        outcome = _outcome;
        cutoff = _cutoff;
    }
}

contract MimirTapeGateTest {
    Vm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));

    NetlistProcessor proc;
    RecordingPool pool;
    MimirTapeGate gate;
    address oracle = address(0x0AC1E);
    bytes32 constant EVIDENCE = keccak256("bundle");

    function setUp() public {
        proc = new NetlistProcessor();
        pool = new RecordingPool();
        gate = new MimirTapeGate(address(this), oracle, address(proc), 7);
        gate.setPool(address(pool));
    }

    function _resolve(uint8 outcome, uint8 confidence, bytes32 evidence, bool agree) internal returns (uint8) {
        vm.prank(oracle);
        gate.resolveWithCutoff(1, outcome, "s", evidence, 100, confidence, agree);
        return pool.outcome();
    }

    function test_netlistIsEightNands() public view {
        require(proc.netlist().length == 56, "8 NAND records of 7 bytes");
    }

    function test_confidentSourcedAgreedVerdictPays() public {
        require(_resolve(1, 90, EVIDENCE, true) == 1, "side A paid");
        require(pool.cutoff() == 100, "cutoff kept");
        require(_resolve(2, 60, EVIDENCE, true) == 2, "side B at the threshold");
    }

    function test_anyMissingConditionRefunds() public {
        require(_resolve(1, 59, EVIDENCE, true) == 4, "low confidence refunds");
        require(pool.cutoff() == 0, "refund drops the cutoff");
        require(_resolve(2, 90, bytes32(0), true) == 4, "no evidence refunds");
        require(_resolve(1, 90, EVIDENCE, false) == 4, "disagreeing sources refund");
    }

    function test_drawsPassThroughWithoutTheCircuit() public {
        proc.setBroken(true);
        require(_resolve(3, 0, bytes32(0), false) == 3, "draw unchanged");
    }

    function test_brokenCircuitFailsClosed() public {
        proc.setBroken(true);
        vm.prank(oracle);
        vm.expectRevert(MimirTapeGate.CircuitFailed.selector);
        gate.resolveWithCutoff(1, 1, "s", EVIDENCE, 100, 90, true);
    }

    function test_onlyOracle() public {
        vm.expectRevert(MimirTapeGate.NotOracle.selector);
        gate.resolveWithCutoff(1, 1, "s", EVIDENCE, 100, 90, true);
    }

    function test_decideIsReadable() public view {
        (uint8 inputs, uint8 outputs, uint8 outcome) = gate.decide(2, 75, EVIDENCE, true);
        require(inputs == 0x1e && outputs == 2 && outcome == 2, "decide");
    }
}
