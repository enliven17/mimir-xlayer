// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.28;

/// TapeOut processor (X Layer): a circuit NFT is evaluated with `eval(id, inputs)`; pin i = bit i, LSB first.
interface ITapeOutProcessor {
    function eval(uint256 id, bytes calldata inputs) external view returns (bytes memory);
}

interface IMimirPoolResolve {
    function resolveWithCutoff(uint256 id, uint8 outcome, string calldata summary, bytes32 evidenceHash, uint256 cutoff) external;
}

/**
 * MimirTapeGate: the pool's `oracle`. Mimir's AI oracle proposes here, and a TapeOut circuit on X Layer decides what
 * reaches the pool. The circuit is Mimir's settlement rule in hardware: a verdict pays one side only when the model
 * was confident, the evidence was sealed, and the sources agreed; otherwise everyone is refunded (UNRESOLVABLE).
 *
 * Circuit pins (5 in, 2 out, 8 NAND):
 *   in0,in1  proposed side: 01 side A, 10 side B
 *   in2      confident: confidence >= minConfidence (computed here, on chain)
 *   in3      evidence: evidenceHash != 0 (computed here, on chain)
 *   in4      sources agree (the oracle's price feeds / source checks)
 *   out0,out1  side A / side B if all three hold, else 00 = refund
 * Draws and unresolvable proposals are refunds already and go straight through.
 *
 * Fails closed: if the processor does not answer in shape, the call reverts and the oracle retries later.
 */
contract MimirTapeGate {
    uint8 internal constant SIDE_A = 1;
    uint8 internal constant SIDE_B = 2;
    uint8 internal constant UNRESOLVABLE = 4;
    uint256 internal constant EVAL_GAS = 300_000;

    address public owner;
    address public oracle;
    address public pool;
    ITapeOutProcessor public processor;
    uint256 public circuitId;
    /// 0–100, the model's confidence a paying verdict needs.
    uint8 public minConfidence = 60;

    event Gated(
        uint256 indexed id, uint8 proposed, uint8 confidence, bool sourcesAgree, uint8 inputs, uint8 outputs, uint8 outcome
    );
    event CircuitSet(address indexed processor, uint256 indexed circuitId);

    error NotOwner();
    error NotOracle();
    error PoolAlreadySet();
    error ZeroAddress();
    error CircuitFailed();

    constructor(address _owner, address _oracle, address _processor, uint256 _circuitId) {
        if (_owner == address(0) || _oracle == address(0) || _processor == address(0)) revert ZeroAddress();
        owner = _owner;
        oracle = _oracle;
        processor = ITapeOutProcessor(_processor);
        circuitId = _circuitId;
        emit CircuitSet(_processor, _circuitId);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    /// Once, after the pool is deployed with this gate as its oracle.
    function setPool(address _pool) external onlyOwner {
        if (pool != address(0)) revert PoolAlreadySet();
        if (_pool == address(0)) revert ZeroAddress();
        pool = _pool;
    }

    function setOracle(address next) external onlyOwner {
        if (next == address(0)) revert ZeroAddress();
        oracle = next;
    }

    function setCircuit(address _processor, uint256 _circuitId) external onlyOwner {
        if (_processor == address(0)) revert ZeroAddress();
        processor = ITapeOutProcessor(_processor);
        circuitId = _circuitId;
        emit CircuitSet(_processor, _circuitId);
    }

    function setMinConfidence(uint8 value) external onlyOwner {
        minConfidence = value > 100 ? 100 : value;
    }

    function transferOwnership(address next) external onlyOwner {
        if (next == address(0)) revert ZeroAddress();
        owner = next;
    }

    /// The circuit's 5 input bits for a proposal.
    function inputsFor(uint8 outcome, uint8 confidence, bytes32 evidenceHash, bool sourcesAgree) public view returns (uint8 bits) {
        if (outcome == SIDE_A) bits = 1;
        else if (outcome == SIDE_B) bits = 2;
        if (confidence >= minConfidence) bits |= 4;
        if (evidenceHash != bytes32(0)) bits |= 8;
        if (sourcesAgree) bits |= 16;
    }

    /// What the circuit makes of a proposal: SIDE_A, SIDE_B or UNRESOLVABLE (refund). Free to call.
    function decide(uint8 outcome, uint8 confidence, bytes32 evidenceHash, bool sourcesAgree)
        public
        view
        returns (uint8 inputs, uint8 outputs, uint8 finalOutcome)
    {
        inputs = inputsFor(outcome, confidence, evidenceHash, sourcesAgree);
        (bool ok, bytes memory ret) = address(processor).staticcall{gas: EVAL_GAS}(
            abi.encodeWithSelector(ITapeOutProcessor.eval.selector, circuitId, abi.encodePacked(inputs))
        );
        if (!ok || ret.length < 96) revert CircuitFailed();
        bytes memory out = abi.decode(ret, (bytes));
        if (out.length != 1 || uint8(out[0]) > 3) revert CircuitFailed();
        outputs = uint8(out[0]);
        // 11 would mean both sides: impossible for the rule, so a refund.
        finalOutcome = outputs == 1 ? SIDE_A : outputs == 2 ? SIDE_B : UNRESOLVABLE;
    }

    /**
     * The oracle's verdict, through the circuit. Side verdicts are rewritten by the circuit; draws and unresolvable
     * verdicts (refunds already) pass unchanged.
     */
    function resolveWithCutoff(
        uint256 id,
        uint8 outcome,
        string calldata summary,
        bytes32 evidenceHash,
        uint256 cutoff,
        uint8 confidence,
        bool sourcesAgree
    ) external {
        if (msg.sender != oracle) revert NotOracle();
        uint8 inputs;
        uint8 outputs;
        uint8 finalOutcome = outcome;
        if (outcome == SIDE_A || outcome == SIDE_B) {
            (inputs, outputs, finalOutcome) = decide(outcome, confidence, evidenceHash, sourcesAgree);
        }
        emit Gated(id, outcome, confidence, sourcesAgree, inputs, outputs, finalOutcome);
        // A refund keeps no cutoff: nobody is paid from it.
        IMimirPoolResolve(pool).resolveWithCutoff(id, finalOutcome, summary, evidenceHash, finalOutcome == outcome ? cutoff : 0);
    }
}
