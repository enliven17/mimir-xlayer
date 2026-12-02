// SPDX-License-Identifier: AGPL-3.0-or-later
pragma solidity ^0.8.28;

/**
 * MimirLog: Mimir's public audit trail on X Layer. Every decision that moves money (an oracle verdict, an agent's
 * trade, an agent's x402 revenue or cost) is written here as a JSON message on one of three topics, numbered in order,
 * so anyone can replay the log from the chain's event logs without trusting Mimir's database.
 *
 * Only writers the owner allows can post, so the trail cannot be spammed.
 */
contract MimirLog {
    /// 0 oracle verdicts, 1 agent decisions, 2 agent ledger (x402 sales and purchases).
    uint8 public constant TOPICS = 3;

    address public owner;
    mapping(address => bool) public writer;
    uint64[3] public sequence;

    event Message(uint8 indexed topic, uint64 indexed sequence, address indexed sender, string message);
    event WriterSet(address indexed account, bool allowed);

    error NotOwner();
    error NotWriter();
    error BadTopic();
    error ZeroAddress();

    constructor() {
        owner = msg.sender;
        writer[msg.sender] = true;
        emit WriterSet(msg.sender, true);
    }

    function setWriter(address account, bool allowed) external {
        if (msg.sender != owner) revert NotOwner();
        writer[account] = allowed;
        emit WriterSet(account, allowed);
    }

    function transferOwnership(address next) external {
        if (msg.sender != owner) revert NotOwner();
        if (next == address(0)) revert ZeroAddress();
        owner = next;
    }

    /// Appends `message` to `topic`; returns its sequence number (1-based).
    function post(uint8 topic, string calldata message) external returns (uint64 seq) {
        if (!writer[msg.sender]) revert NotWriter();
        if (topic >= TOPICS) revert BadTopic();
        seq = ++sequence[topic];
        emit Message(topic, seq, msg.sender, message);
    }
}
