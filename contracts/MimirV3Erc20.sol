// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// The entry-fee rate per account (contracts/MimirFees.sol).
interface IMimirFees {
    function entryBps(address account) external view returns (uint16);
}

/// The slice of USDC (Circle FiatToken v2) the ERC-20 ports use.
interface IUsdc {
    function decimals() external view returns (uint8);
    function balanceOf(address account) external view returns (uint256);
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external;
}

/**
 * MimirV3Erc20 — the VS (duel) market on a chain where USDC is an ERC-20
 * (Hedera: Circle's HTS token through its ERC-20 facade, 6 decimals; gas is
 * HBAR). It uses wallet-bound private invitations and permits paused,
 * undisputed proposals to refund after grace. Its runtime is over the EIP-170
 * limit, so it is not deployed on Hedera yet (pools only).
 * The other differences are the money transport and amount constants:
 *
 *   - `usdc` is immutable, set by a new LAST constructor argument (must have code):
 *     constructor(owner, arbiter, oracle, feeRecipient, fees, disputeWindow, minStake, usdc).
 *   - createClaim, createRematch, challengeClaim and disputeResolution are no
 *     longer payable: the caller approves this contract and the stake (`stakeAmount`, already a parameter,
 *     so the signatures are unchanged) or DISPUTE_BOND is pulled with
 *     transferFrom (SafeERC20-style), and the received balance delta must
 *     equal the amount (no fee-on-transfer surprises). There is no receive():
 *     ETH sent to the contract reverts, as before.
 *   - No ...WithPermit variants (unlike MimirPoolErc20): with the port the
 *     runtime is close to the 24,576-byte EIP-170 limit. Approve first, or batch
 *     approve + call in one smart-account user operation.
 *   - Settlement pushes are low-level USDC transfer calls. A transfer that
 *     reverts or returns false (blacklisted recipient, USDC paused) is parked in
 *     pendingWithdrawals, exactly as a refused native push was, so one bad
 *     recipient never blocks a settlement. Tokens that return no bool count as
 *     success. withdrawTo/claimFeesTo exist for a blacklisted account.
 *   - PUSH_GAS now means the gas that must be LEFT before each settlement push
 *     (100k, the push itself forwards all gas): a caller cannot starve a USDC
 *     transfer into failing (63/64 rule) and so force payouts into parking.
 *   - getPlatformStats().balance is usdc.balanceOf(this), not the native balance.
 *   - The short-dispute-window exemption covers X Layer testnet (1952)
 *     and a local chain (31337).
 *   - Constants rescaled from 18 to 6 decimals: MIN_STAKE_FLOOR 1e16 -> 1e4
 *     (0.01 USDC), MIN_STAKE_CEILING 100e18 -> 100e6 (100 USDC), DISPUTE_BOND
 *     2e18 -> 2e6 (2 USDC). Everything else is bps, counts or seconds. Caps set
 *     with setCaps are raw token units, so 6 decimals here.
 *   - Rounding: fees round down, at most 1 unit (1e-6 USDC) per computation.
 *     At the 0.01 USDC floor the 0.5% entry fee is 50 units (0.1%: 10 units);
 *     a copy-trade profit under 100 units pays no copy fee. Pool-odds shares
 *     round down and the dust goes back to the creator, as before.
 *
 * Market rules:
 *
 * Fees:
 *   - An entry fee on every stake that opens or joins a claim (create,
 *     rematch, challenge): MimirFees.entryBps(msg.sender) of the amount sent,
 *     0.5% by default and less with a signed ticket. The
 *     rest is the stake. The fee is earned on entry and kept on refunds.
 *   - No fee on winnings, except on copy trades: a position opened with a
 *     `referrer` (the basket creator it copies) pays REFERRER_FEE_BPS of its
 *     PROFIT to the referrer and COPY_FEE_BPS to the platform. Never on a
 *     loss, a draw or a refund, so a winner never gets back less than staked.
 *   - The fee recipient changes only through a timelock. Fees accrue to a
 *     pull balance: a push to a recipient that reverts would take the whole
 *     settlement down with it.
 *   - Settlement pushes that fail are parked (see above), never reverted.
 *   - An escape hatch: an ACTIVE claim the oracle has not resolved within
 *     RESOLUTION_GRACE_SECONDS of its deadline can be refunded by anyone.
 *   - Separate roles, set at deploy: the owner (a multisig), the arbiter that
 *     rules disputes, the oracle (a hot key that may never also be owner,
 *     arbiter or fee recipient) and the fee recipient.
 *   - Two-step ownership and a timelocked oracle change; the owner can revoke
 *     the oracle instantly, veto a proposal to the arbiter, cap stakes and pause.
 *   - Pause stops new positions AND settlement (propose, finalize, rulings), so a
 *     stolen oracle key cannot pay out; refunds stay open, so funds can always
 *     leave: cancel, withdraw, and refundExpired, which while paused refunds
 *     every stake instead of honouring a proposal.
 *
 * Private claims use a creator-managed wallet allowlist, never a shared secret.
 * Call setInvited after creation; a new private claim or rematch starts with
 * no invited wallets. The legacy inviteKey arguments are ignored for ABI
 * compatibility. Questions, positions and invited addresses remain public.
 */
contract MimirV3Erc20 {
    // ── State constants ───────────────────────────────────────────────────────
    uint8 public constant ST_OPEN        = 0;
    uint8 public constant ST_ACTIVE      = 1;
    uint8 public constant ST_RESOLVED    = 2;
    uint8 public constant ST_CANCELLED   = 3;
    /// The oracle has proposed a verdict; it can be disputed until the window closes.
    uint8 public constant ST_PROPOSED    = 4;
    /// A participant disputed the proposal; the arbiter (owner) decides.
    uint8 public constant ST_DISPUTED    = 5;

    // Winner side constants
    uint8 public constant SIDE_NONE          = 0;
    uint8 public constant SIDE_CREATOR       = 1;
    uint8 public constant SIDE_CHALLENGERS   = 2;
    uint8 public constant SIDE_DRAW          = 3;
    uint8 public constant SIDE_UNRESOLVABLE  = 4;

    // ── Limits ────────────────────────────────────────────────────────────────
    uint256 public constant MAX_CHALLENGERS        = 100;
    /// Pool odds: the challengers' total stake may not exceed this multiple of
    /// the creator's stake, so each challenger's upside stays meaningful.
    uint256 public constant MAX_POOL_MULTIPLE      = 5;
    /// Smallest stake (gross, USDC, 6 or 18 decimals) that opens or joins a claim, fixed at deploy (0.01 to 100 USDC).
    uint256 public immutable MIN_STAKE;
    uint256 public immutable MIN_STAKE_FLOOR;
    uint256 public immutable MIN_STAKE_CEILING;
    /// What a dispute costs, apart from the stake minimum: cheap bets must not make disputes cheap to spam.
    uint256 public immutable DISPUTE_BOND;
    uint256 public constant DEFAULT_PAYOUT_BPS     = 20_000;    // 2x
    /// Fixed odds pay at most 10x: beyond it a challenge overflows the liability math and blocks the claim.
    uint256 public constant MAX_PAYOUT_BPS         = 100_000;
    /// A claim may close at most a year out, so a challenged stake is never locked indefinitely.
    uint256 public constant MAX_DEADLINE_AHEAD     = 365 days;
    /// Entry fees above 1% are refused, whatever the fee contract answers.
    uint256 public constant MAX_ENTRY_BPS          = 100;

    // Anti-sniping: no new challenges accepted in the final N seconds before
    // a claim's deadline. Stops late-information actors from waiting to see
    // the outcome and slipping in a zero-risk bet.
    uint256 public constant CHALLENGE_LOCK_SECONDS = 60;

    // ── Fees ──────────────────────────────────────────────────────────────────
    /// Copy trades: the referrer's (basket creator's) share of a winning position's profit.
    uint16  public constant REFERRER_FEE_BPS = 100;
    /// Copy trades: the platform's share of a winning position's profit.
    uint16  public constant COPY_FEE_BPS = 100;
    /// A new fee recipient waits this long.
    uint256 public constant FEE_TIMELOCK_SECONDS = 2 days;
    /// An oracle change waits this long, so participants can react to a new settler.
    uint256 public constant ORACLE_TIMELOCK_SECONDS = 2 days;
    /// An ownership transfer waits this long, so a stolen owner key cannot
    /// install a new arbiter before anyone can react.
    uint256 public constant OWNERSHIP_TIMELOCK_SECONDS = 2 days;
    /// After deadline + this, an unresolved ACTIVE claim can be refunded by anyone.
    uint256 public constant RESOLUTION_GRACE_SECONDS = 7 days;
    /// Gas that must be left before each settlement push (which forwards all gas): well above what a USDC
    /// transfer costs, so a caller cannot starve a push into failing and force the payout into parking.
    uint256 public constant PUSH_GAS = 100_000;
    /// Upper bound on the dispute window, so a deploy cannot park payouts for weeks.
    uint256 public constant MAX_DISPUTE_WINDOW = 7 days;
    /// Off testnet a proposal stays disputable at least this long.
    uint256 public constant MIN_LIVE_DISPUTE_WINDOW = 1 days;

    // ── Storage ───────────────────────────────────────────────────────────────
    struct Claim {
        address creator;
        string  question;
        string  creatorPosition;
        string  counterPosition;
        string  resolutionUrl;
        uint256 creatorStake;
        uint256 totalChallengerStake;
        uint256 reservedCreatorLiability;
        uint256 deadline;
        uint8   state;
        uint8   winnerSide;
        string  resolutionSummary;
        uint8   confidence;
        string  category;
        uint256 parentId;
        uint256 challengerCount;
        uint256 createdAt;
        // Market config
        string  marketType;          // binary | moneyline | spread | total | prop | custom
        string  oddsMode;            // pool | fixed
        uint256 challengerPayoutBps; // for fixed odds (e.g. 20000 = 2x)
        string  handicapLine;
        string  settlementRule;
        uint256 maxChallengers;
        bool    isPrivate;
        bytes32 inviteKeyHash;       // legacy ABI field, always zero; access uses invited
        bytes32 evidenceHash;        // Proof-of-Reasoning root of the audit bundle (lib/verdict-bundle.ts)
    }

    mapping(uint256 => Claim)   public claims;
    /// Referrer (copied basket's creator) of the creator's position, set at creation.
    mapping(uint256 => address) public claimReferrer;
    /// Entry fees taken on a claim (creator and challengers), for display.
    mapping(uint256 => uint256) public claimEntryFees;

    // claimId * MAX_CHALLENGERS + index → address / net stake / referrer
    mapping(uint256 => address) public challengerAddresses;
    mapping(uint256 => uint256) public challengerStakes;
    mapping(uint256 => uint256) private _challengedAt;
    /// 0 includes every deposit; otherwise only deposits strictly before the cutoff compete.
    mapping(uint256 => uint256) public settlementCutoff;
    event SettlementCutoffSet(uint256 indexed id, uint256 cutoff);
    error BadCutoff();
    error AlreadyChallenged();
    error ChallengeWindowClosed();
    error CreatorHasInsufficientLiquidity();
    error DeadlineInPast();
    error DeadlineTooFar();
    error DisputeWindowClosed();
    error DisputeWindowOpen();
    error EmptyQuestion();
    error EntryFeeTooHigh();
    error FeeClaimFailed();
    error Full();
    error InvalidVerdict();
    error IsPaused();
    error NoFees();
    error NotAParticipant();
    error NotActive();
    error NotCreator();
    error NotDisputed();
    error NotOpen();
    error NotOracle();
    error NotOwner();
    error NotPendingOwner();
    error NotYetExpired();
    error NothingQueued();
    error NothingToDispute();
    error NothingToWithdraw();
    error OracleGraceNotOver();
    error PayoutTooHigh();
    error SelfChallenge();
    error StakeTooSmall();
    error Timelocked();
    error WithdrawFailed();
    error ZeroOracle();
    error ZeroOwner();
    error ZeroRecipient();

    mapping(uint256 => address) public challengerReferrer;
    // Prevents double-entry per claim
    mapping(uint256 => mapping(address => bool)) public hasChallenged;
    /// Only the claim's creator can grant or revoke access to a private claim.
    mapping(uint256 => mapping(address => bool)) public invited;

    mapping(address => uint256) public wins;
    mapping(address => uint256) public losses;

    // Pull-payment fallback. A payout is normally pushed during resolveClaim,
    // but if the recipient's receive() reverts (e.g. a contract that refuses
    // funds), the amount is parked here instead of reverting the whole
    // settlement — one bad recipient can't freeze everyone else's payout.
    // The recipient pulls it later via withdraw().
    mapping(address => uint256) public pendingWithdrawals;

    /// Fees owed to a recipient, claimed with claimFees(). Never pushed.
    mapping(address => uint256) public accruedFees;

    uint256 public claimCount;
    uint256 public totalResolved;
    uint256 public lifetimeFeesAccrued;
    uint256 public lifetimeFeesClaimed;

    address public owner;
    /// Rules disputed and vetoed proposals. Set by the owner; never the oracle.
    address public arbiter;
    /// Owner-appointed independent reviewer; zero disables its extra dispute right.
    address public auditAgent;
    address public pendingOwner;
    /// Timestamp from which pendingOwner may accept. 0 = nothing queued.
    uint256 public pendingOwnerEta;
    address public oracle; // off-chain AI oracle agent
    address public pendingArbiter;
    uint256 public pendingArbiterEta;
    address public pendingOracle;
    /// Timestamp from which pendingOracle may be installed. 0 = nothing queued.
    uint256 public pendingOracleEta;
    /// Stops new positions and settlement; never refunds or withdrawals.
    bool public paused;
    /// Guarded launch: the most one account may hold in a claim, and the most a claim may hold (net, 0 = no cap).
    uint256 public maxAccountStake;
    uint256 public maxMarketStake;
    /// Optional early close per claim (e.g. kickoff): challenges stop at lockAt instead of near the deadline.
    mapping(uint256 => uint256) public lockAt;

    /// Seconds a proposed verdict stays disputable. 0 settles immediately (v3.0 behaviour).
    uint256 public immutable disputeWindow;

    struct Proposal {
        uint8   winnerSide;
        uint8   confidence;
        uint64  proposedAt;
        uint64  disputedAt;
        address disputer;
        uint256 bond;
        bytes32 evidenceHash;
        string  summary;
    }
    mapping(uint256 => Proposal) public proposals;

    /// Entry-fee rates per account.
    IMimirFees public immutable fees;
    /// The stake token (USDC, 6 decimals).
    IUsdc public immutable usdc;
    /// Receives entry fees, the copy-trade platform share and forfeited dispute bonds.
    address public feeRecipient;
    address public pendingFeeRecipient;
    /// Timestamp from which pendingFeeRecipient may be installed. 0 = nothing queued.
    uint256 public pendingFeeRecipientEta;

    /// Reentrancy lock: 1 = free, 2 = entered.
    uint256 private _lock = 1;

    // ── Events ────────────────────────────────────────────────────────────────
    event ClaimCreated(uint256 indexed id, address indexed creator, string category);
    event ClaimChallenged(uint256 indexed id, address indexed challenger, uint256 stake);
    event InviteUpdated(uint256 indexed id, address indexed account, bool allowed);
    event ClaimResolved(uint256 indexed id, uint8 winnerSide, string summary, uint8 confidence, bytes32 evidenceHash);
    event ClaimCancelled(uint256 indexed id, uint256 refunded);
    event OracleChanged(address indexed previous, address indexed next);
    event WithdrawalPending(address indexed to, uint256 amount);
    event Withdrawal(address indexed account, address indexed to, uint256 amount);
    event ReferrerSet(uint256 indexed id, address indexed participant, address indexed referrer);
    event FeeRecipientQueued(address indexed next, uint256 eta);
    event FeeRecipientCancelled(address indexed next);
    event FeeRecipientChanged(address indexed previous, address indexed next);
    event FeeAccrued(uint256 indexed id, address indexed recipient, uint256 amount);
    event FeeClaimed(address indexed recipient, address indexed to, uint256 amount);
    event MarketSettled(uint256 indexed id, uint256 totalPaid, uint256 totalFees);
    event ClaimExpiredRefund(uint256 indexed id, address indexed caller);
    event OwnershipTransferStarted(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);
    event OwnershipTransferCancelled(address indexed pendingOwner);
    event OracleChangeQueued(address indexed next, uint256 eta);
    event OracleChangeCancelled(address indexed next);
    event Paused(bool paused);
    event ResolutionProposed(uint256 indexed id, uint8 winnerSide, uint8 confidence, bytes32 evidenceHash, uint256 disputableUntil);
    event ResolutionDisputed(uint256 indexed id, address indexed disputer, uint256 bond);
    event DisputeResolved(uint256 indexed id, uint8 winnerSide, bool disputerRight);
    event ArbiterChanged(address indexed previous, address indexed next);
    event ArbiterChangeQueued(address indexed next, uint256 eta);
    event AuditAgentChanged(address indexed previous, address indexed next);
    event CapsChanged(uint256 maxMarketStake, uint256 maxAccountStake);
    event LockSet(uint256 indexed id, uint256 lockAt);

    // Custom errors for reverts added after the 2026-10-06 review (EIP-170 budget).
    error Reentrant();
    error GraceOver();
    /// A pool-odds challenge would take the challenger side past MAX_POOL_MULTIPLE x the creator's stake.
    error PoolFull();
    error ZeroAddress();
    /// The oracle may never also be owner, arbiter or fee recipient.
    error RoleCollision();
    error WindowTooShort();
    error NotArbiter();
    error CapExceeded();
    error BadLock();
    error Locked();
    error NotProposed();
    error WindowClosed();
    /// A USDC pull failed, or did not deliver exactly the amount.
    error TransferFailed();
    /// Too little gas left for a settlement push.
    error LowGas();
    error NotInvited();
    error BadInvite();
    error ClaimNotFound();

    // ── Modifiers ─────────────────────────────────────────────────────────────
    // Modifiers call private checks so the code exists once, not per function (EIP-170).
    modifier onlyOwner() {
        _checkOwner();
        _;
    }

    modifier onlyOracle() {
        _checkOracle();
        _;
    }

    modifier whenNotPaused() {
        _checkNotPaused();
        _;
    }

    function _checkOwner() private view {
        if (msg.sender != owner) revert NotOwner();
    }

    function _checkOracle() private view {
        if (msg.sender != oracle) revert NotOracle();
    }

    function _checkNotPaused() private view {
        if (paused) revert IsPaused();
    }

    /// Every entry point that can move value takes the lock (kept from the native version; USDC has no hooks).
    modifier nonReentrant() {
        _enter();
        _;
        _lock = 1;
    }

    function _enter() private {
        if (_lock != 1) revert Reentrant();
        _lock = 2;
    }

    // ── Constructor ───────────────────────────────────────────────────────────
    constructor(
        address _owner,
        address _arbiter,
        address _oracle,
        address _feeRecipient,
        IMimirFees _fees,
        uint256 _disputeWindow,
        uint256 _minStake,
        IUsdc _usdc
    ) {
        if (_owner == address(0) || _arbiter == address(0) || _oracle == address(0) || _feeRecipient == address(0)) {
            revert ZeroAddress();
        }
        if (_oracle == _owner || _oracle == _arbiter || _oracle == _feeRecipient) revert RoleCollision();
        require(address(_fees).code.length > 0, "Mimir: fees has no code");
        require(address(_usdc).code.length > 0, "Mimir: usdc has no code");
        uint8 dec = _usdc.decimals();
        require(dec == 6 || dec == 18, "Mimir: bad usdc decimals");
        uint256 unit = dec == 18 ? 1e18 : 1e6;
        uint256 floor = unit / 100;
        uint256 ceiling = 100 * unit;
        require(_minStake >= floor && _minStake <= ceiling, "Mimir: min stake out of range");
        MIN_STAKE_FLOOR = floor;
        MIN_STAKE_CEILING = ceiling;
        DISPUTE_BOND = 2 * unit;
        MIN_STAKE = _minStake;
        usdc = _usdc;
        // Hedera: no explicit HTS association here (unlike MimirPoolErc20). A contract created through the JSON-RPC
        // relay gets unlimited automatic associations, and the call would push this contract over EIP-170.
        require(_disputeWindow <= MAX_DISPUTE_WINDOW, "Mimir: dispute window too long");
        // Test chain ids 84532 and 97 and a local chain may test short windows; anywhere else a day at least.
        if (block.chainid != 196 && block.chainid != 1952 && block.chainid != 31337 && _disputeWindow < MIN_LIVE_DISPUTE_WINDOW) {
            revert WindowTooShort();
        }
        disputeWindow = _disputeWindow;
        owner  = _owner;
        arbiter = _arbiter;
        oracle = _oracle;
        fees   = _fees;
        feeRecipient = _feeRecipient;
        emit OwnershipTransferred(address(0), _owner);
        emit ArbiterChanged(address(0), _arbiter);
        emit OracleChanged(address(0), _oracle);
        emit FeeRecipientChanged(address(0), _feeRecipient);
    }

    // ── Admin ─────────────────────────────────────────────────────────────────
    /// Queue a new oracle, installable after ORACLE_TIMELOCK_SECONDS, so a
    /// compromised owner key cannot make itself the settler and resolve open
    /// markets before anyone notices.
    function queueOracle(address _oracle) external onlyOwner {
        if (_oracle == address(0)) revert ZeroOracle();
        if (_oracle == owner || _oracle == arbiter || _oracle == feeRecipient) revert RoleCollision();
        pendingOracle = _oracle;
        pendingOracleEta = block.timestamp + ORACLE_TIMELOCK_SECONDS;
        emit OracleChangeQueued(_oracle, pendingOracleEta);
    }

    /// Emergency: the oracle loses its power at once (no claim can be proposed). A
    /// replacement still goes through queueOracle and the timelock.
    function revokeOracle() external onlyOwner {
        emit OracleChanged(oracle, address(0));
        oracle = address(0);
    }

    /// The arbiter is the owner's choice (often the same multisig), never the oracle.
    /// Only grants bonded dispute admission. No settlement or administration authority.
    function setAuditAgent(address next) external onlyOwner {
        if (next != address(0) && (next == owner || next == arbiter || next == oracle || next == feeRecipient)) revert RoleCollision();
        emit AuditAgentChanged(auditAgent, next);
        auditAgent = next;
    }

    function _checkAuditCollision(address next) internal view {
        if (next != address(0) && next == auditAgent) revert RoleCollision();
    }

    /// Queue a new arbiter, installable after ORACLE_TIMELOCK_SECONDS (anyone executes): the owner cannot swap the
    /// dispute judge mid-window. Queuing again replaces the pending one; queuing the current arbiter cancels in effect.
    function setArbiter(address next) external onlyOwner {
        if (next == address(0)) revert ZeroAddress();
        if (next == oracle) revert RoleCollision();
        _checkAuditCollision(next);
        pendingArbiter = next;
        pendingArbiterEta = block.timestamp + ORACLE_TIMELOCK_SECONDS;
        emit ArbiterChangeQueued(next, pendingArbiterEta);
    }

    function executeArbiter() external {
        address next = pendingArbiter;
        if (pendingArbiterEta == 0) revert NothingQueued();
        if (block.timestamp < pendingArbiterEta) revert Timelocked();
        if (next == oracle) revert RoleCollision();
        _checkAuditCollision(next);
        emit ArbiterChanged(arbiter, next);
        arbiter = next;
        pendingArbiter = address(0);
        pendingArbiterEta = 0;
    }

    /// Guarded launch caps (net USDC, 0 = none). They only gate new positions.
    function setCaps(uint256 market, uint256 account) external onlyOwner {
        maxMarketStake = market;
        maxAccountStake = account;
        emit CapsChanged(market, account);
    }

    function cancelOracle() external onlyOwner {
        if (pendingOracleEta == 0) revert NothingQueued();
        emit OracleChangeCancelled(pendingOracle);
        pendingOracle = address(0);
        pendingOracleEta = 0;
    }

    /// Permissionless once the timelock has elapsed, like executeFeeRecipient.
    function executeOracle() external {
        if (pendingOracleEta == 0) revert NothingQueued();
        if (block.timestamp < pendingOracleEta) revert Timelocked();
        _checkAuditCollision(pendingOracle);
        emit OracleChanged(oracle, pendingOracle);
        oracle = pendingOracle;
        pendingOracle = address(0);
        pendingOracleEta = 0;
    }

    /// Step one of two: the new owner must accept, so a typo cannot brick admin,
    /// and cannot accept before OWNERSHIP_TIMELOCK_SECONDS. Queuing again restarts the clock.
    function transferOwnership(address _owner) external onlyOwner {
        if (_owner == address(0)) revert ZeroOwner();
        pendingOwner = _owner;
        pendingOwnerEta = block.timestamp + OWNERSHIP_TIMELOCK_SECONDS;
        emit OwnershipTransferStarted(owner, _owner);
    }

    function cancelOwnershipTransfer() external onlyOwner {
        if (pendingOwnerEta == 0) revert NothingQueued();
        emit OwnershipTransferCancelled(pendingOwner);
        pendingOwner = address(0);
        pendingOwnerEta = 0;
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        if (block.timestamp < pendingOwnerEta) revert Timelocked();
        _checkAuditCollision(msg.sender);
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
        pendingOwnerEta = 0;
    }

    function setPaused(bool _paused) external onlyOwner {
        paused = _paused;
        emit Paused(_paused);
    }

    // ── Fee recipient (timelocked) ────────────────────────────────────────────
    function queueFeeRecipient(address next) external onlyOwner {
        if (next == address(0)) revert ZeroRecipient();
        pendingFeeRecipient = next;
        pendingFeeRecipientEta = block.timestamp + FEE_TIMELOCK_SECONDS;
        emit FeeRecipientQueued(next, pendingFeeRecipientEta);
    }

    function cancelFeeRecipient() external onlyOwner {
        if (pendingFeeRecipientEta == 0) revert NothingQueued();
        emit FeeRecipientCancelled(pendingFeeRecipient);
        pendingFeeRecipient = address(0);
        pendingFeeRecipientEta = 0;
    }

    /// Permissionless once due: the owner cannot queue a change and then quietly withhold it.
    function executeFeeRecipient() external {
        if (pendingFeeRecipientEta == 0) revert NothingQueued();
        if (block.timestamp < pendingFeeRecipientEta) revert Timelocked();
        _checkAuditCollision(pendingFeeRecipient);
        emit FeeRecipientChanged(feeRecipient, pendingFeeRecipient);
        feeRecipient = pendingFeeRecipient;
        pendingFeeRecipient = address(0);
        pendingFeeRecipientEta = 0;
    }

    // ── Internal helpers ──────────────────────────────────────────────────────
    function _chKey(uint256 claimId, uint256 index) internal pure returns (uint256) {
        return claimId * MAX_CHALLENGERS + index;
    }

    /// Pull `amount` USDC from msg.sender, keep msg.sender's entry fee and
    /// return the rest: the stake that is recorded and can be won or refunded.
    function _takeEntry(uint256 claimId, uint256 amount) internal returns (uint256 net) {
        _pull(amount);
        uint256 bps = fees.entryBps(msg.sender);
        if (bps > MAX_ENTRY_BPS) revert EntryFeeTooHigh();
        uint256 fee = (amount * bps) / 10_000;
        if (fee != 0) {
            _accrue(claimId, feeRecipient, fee);
            claimEntryFees[claimId] += fee;
        }
        net = amount - fee;
    }

    function _checkCaps(uint256 mine, uint256 total) private view {
        if ((maxAccountStake != 0 && mine > maxAccountStake) || (maxMarketStake != 0 && total > maxMarketStake)) {
            revert CapExceeded();
        }
    }

    function _accrue(uint256 claimId, address to, uint256 amount) internal {
        accruedFees[to] += amount;
        lifetimeFeesAccrued += amount;
        emit FeeAccrued(claimId, to, amount);
    }

    /// A USDC call that reports failure instead of reverting: a revert (a
    /// blacklisted party, USDC paused) and a false return both count as
    /// failure; no return data (a non-standard token) counts as success.
    function _callUsdc(bytes memory data) private returns (bool ok) {
        address t = address(usdc);
        assembly ("memory-safe") {
            ok := call(gas(), t, 0, add(data, 0x20), mload(data), 0, 0x20)
            ok := and(ok, or(iszero(returndatasize()), and(gt(returndatasize(), 31), eq(mload(0), 1))))
        }
    }

    function _trySend(address to, uint256 amount) internal returns (bool) {
        return _callUsdc(abi.encodeCall(IUsdc.transfer, (to, amount)));
    }

    /// This contract's USDC balance (assembly: one small copy instead of a high-level call per use, EIP-170).
    function _balance() private view returns (uint256 b) {
        address t = address(usdc);
        assembly ("memory-safe") {
            mstore(0, 0x70a08231) // balanceOf(address)
            mstore(0x20, address())
            let ok := staticcall(gas(), t, 28, 36, 0, 0x20)
            // Separate statement: Yul evaluates arguments right to left, so returndatasize() must come after the call.
            if iszero(and(ok, gt(returndatasize(), 31))) { revert(0, 0) }
            b := mload(0)
        }
    }

    /// Pull exactly `amount` from msg.sender (needs an allowance): the balance must grow by `amount`.
    function _pull(uint256 amount) private {
        uint256 before = _balance();
        if (
            !_callUsdc(abi.encodeCall(IUsdc.transferFrom, (msg.sender, address(this), amount)))
                || _balance() != before + amount
        ) revert TransferFailed();
    }

    function _transfer(address to, uint256 amount) internal {
        if (amount == 0) return;
        if (gasleft() < PUSH_GAS) revert LowGas();
        if (!_trySend(to, amount)) {
            // Failed push (blacklisted recipient, USDC paused) → park for pull-withdrawal
            // so a single uncooperative recipient can't revert the settlement.
            pendingWithdrawals[to] += amount;
            emit WithdrawalPending(to, amount);
        }
    }

    /**
     * Pay a winner. Only a copy trade (a position with a referrer) pays a fee
     * on winnings: REFERRER_FEE_BPS of the profit to the referrer and
     * COPY_FEE_BPS to the platform. The base is `gross - principal` floored at
     * zero, so a refund and a break-even win are free and a winner never gets
     * back less than staked. Nobody pays themselves: a referrer or fee
     * recipient who is the winner waives that leg.
     *
     * The referrer is chosen by the account that opened the position, with no
     * allowlist: a passkey account signs a hash, so a compromised front end can
     * already make it do anything; a list would only have guarded this 1%.
     */
    function _payWinner(
        uint256 claimId,
        address to,
        uint256 gross,
        uint256 principal,
        address referrer
    ) internal returns (uint256 paid, uint256 taken) {
        uint256 profit = gross > principal ? gross - principal : 0;
        if (profit != 0 && referrer != address(0) && referrer != to) {
            uint256 refFee = (profit * REFERRER_FEE_BPS) / 10_000;
            if (refFee != 0) _accrue(claimId, referrer, refFee);
            uint256 copyFee = feeRecipient == to ? 0 : (profit * COPY_FEE_BPS) / 10_000;
            if (copyFee != 0) _accrue(claimId, feeRecipient, copyFee);
            taken = refFee + copyFee;
        }
        paid = gross - taken;
        _transfer(to, paid);
    }

    // ── Withdraw: pull a parked payout ────────────────────────────────────────
    function withdraw() external {
        _withdrawTo(msg.sender);
    }

    /// Pull a parked payout to another address. A USDC-blacklisted recipient
    /// can never receive at its own address, so without this it stays stuck.
    function withdrawTo(address to) external {
        if (to == address(0)) revert ZeroRecipient();
        _withdrawTo(to);
    }

    function _withdrawTo(address to) internal nonReentrant {
        uint256 amount = pendingWithdrawals[msg.sender];
        if (amount <= 0) revert NothingToWithdraw();
        pendingWithdrawals[msg.sender] = 0; // effects before interaction (reentrancy-safe)
        if (!(_trySend(to, amount))) revert WithdrawFailed();
        emit Withdrawal(msg.sender, to, amount);
    }

    // ── Claim accrued fees ────────────────────────────────────────────────────
    function claimFees() external {
        _claimFeesTo(msg.sender);
    }

    /// Claim to another address: a blocklisted fee recipient could never be paid otherwise.
    function claimFeesTo(address to) external {
        if (to == address(0)) revert ZeroRecipient();
        _claimFeesTo(to);
    }

    function _claimFeesTo(address to) internal nonReentrant {
        uint256 amount = accruedFees[msg.sender];
        if (amount <= 0) revert NoFees();
        accruedFees[msg.sender] = 0;
        lifetimeFeesClaimed += amount;
        if (!(_trySend(to, amount))) revert FeeClaimFailed();
        emit FeeClaimed(msg.sender, to, amount);
    }

    function _grossPayout(uint256 stake, uint256 bps) internal pure returns (uint256) {
        return (stake * bps) / 10_000;
    }

    // ── Write: create ─────────────────────────────────────────────────────────
    struct CreateArgs {
        string  question;
        string  creatorPosition;
        string  counterPosition;
        string  resolutionUrl;
        uint256 deadline;
        uint256 stakeAmount;
        string  category;
        uint256 parentId;
        string  marketType;
        string  oddsMode;
        uint256 challengerPayoutBps;
        string  handicapLine;
        string  settlementRule;
        uint256 maxChallengers;
        bool    isPrivate;
        address referrer;
    }

    function createClaim(
        string  calldata question,
        string  calldata creatorPosition,
        string  calldata counterPosition,
        string  calldata resolutionUrl,
        uint256          deadline,
        uint256          stakeAmount,
        string  calldata category,
        uint256          parentId,
        string  calldata marketType,
        string  calldata oddsMode,
        uint256          challengerPayoutBps,
        string  calldata handicapLine,
        string  calldata settlementRule,
        uint256          maxChallengers,
        bool             isPrivate,
        string  calldata /* legacyInviteKey */,
        address          referrer
    ) external whenNotPaused nonReentrant returns (uint256 id) {
        return _createClaim(CreateArgs({
            question:            question,
            creatorPosition:     creatorPosition,
            counterPosition:     counterPosition,
            resolutionUrl:       resolutionUrl,
            deadline:            deadline,
            stakeAmount:         stakeAmount,
            category:            category,
            parentId:            parentId,
            marketType:          marketType,
            oddsMode:            oddsMode,
            challengerPayoutBps: challengerPayoutBps,
            handicapLine:        handicapLine,
            settlementRule:      settlementRule,
            maxChallengers:      maxChallengers,
            isPrivate:           isPrivate,
            referrer:            referrer
        }));
    }

    function _createClaim(CreateArgs memory a) internal returns (uint256 id) {
        if (a.stakeAmount < MIN_STAKE) revert StakeTooSmall();
        if (a.deadline <= block.timestamp) revert DeadlineInPast();
        if (a.deadline > block.timestamp + MAX_DEADLINE_AHEAD) revert DeadlineTooFar();
        if (bytes(a.question).length <= 0) revert EmptyQuestion();
        // Private claims start closed; only explicit wallet grants enable entry.

        // Normalise odds params
        bool isFixed = _strEq(a.oddsMode, "fixed");
        uint256 payoutBps = isFixed
            ? (a.challengerPayoutBps >= 10_000 ? a.challengerPayoutBps : DEFAULT_PAYOUT_BPS)
            : 0;
        if (payoutBps > MAX_PAYOUT_BPS) revert PayoutTooHigh();

        uint256 maxCh = (a.maxChallengers == 0 || a.maxChallengers > MAX_CHALLENGERS)
            ? MAX_CHALLENGERS
            : a.maxChallengers;

        claimCount++;
        id = claimCount;
        uint256 net = _takeEntry(id, a.stakeAmount);
        _checkCaps(net, net);

        claims[id] = Claim({
            creator:                  msg.sender,
            question:                 a.question,
            creatorPosition:          a.creatorPosition,
            counterPosition:          a.counterPosition,
            resolutionUrl:            a.resolutionUrl,
            creatorStake:             net,
            totalChallengerStake:     0,
            reservedCreatorLiability: 0,
            deadline:                 a.deadline,
            state:                    ST_OPEN,
            winnerSide:               SIDE_NONE,
            resolutionSummary:        "",
            confidence:               0,
            category:                 bytes(a.category).length > 0 ? a.category : "custom",
            parentId:                 a.parentId,
            challengerCount:          0,
            createdAt:                block.timestamp,
            marketType:               bytes(a.marketType).length > 0 ? a.marketType : "binary",
            oddsMode:                 isFixed ? "fixed" : "pool",
            challengerPayoutBps:      payoutBps,
            handicapLine:             a.handicapLine,
            settlementRule:           a.settlementRule,
            maxChallengers:           maxCh,
            isPrivate:                a.isPrivate,
            inviteKeyHash:            bytes32(0),
            evidenceHash:             bytes32(0)
        });

        if (a.referrer != address(0)) {
            claimReferrer[id] = a.referrer;
            emit ReferrerSet(id, msg.sender, a.referrer);
        }

        emit ClaimCreated(id, msg.sender, claims[id].category);
    }

    // Rematch: a new claim inheriting fields from a parent. An internal call,
    // so the caller (not this contract) is the creator and pays the stake.
    function createRematch(
        uint256 parentId,
        uint256 deadline,
        uint256 stakeAmount,
        string  calldata /* legacyInviteKey */
    ) external whenNotPaused nonReentrant returns (uint256 id) {
        Claim storage parent = claims[parentId];
        if (parent.creator == address(0)) revert ClaimNotFound();

        return _createClaim(CreateArgs({
            question:            parent.question,
            creatorPosition:     parent.creatorPosition,
            counterPosition:     parent.counterPosition,
            resolutionUrl:       parent.resolutionUrl,
            deadline:            deadline,
            stakeAmount:         stakeAmount,
            category:            parent.category,
            parentId:            parentId,
            marketType:          parent.marketType,
            oddsMode:            parent.oddsMode,
            challengerPayoutBps: parent.challengerPayoutBps,
            handicapLine:        parent.handicapLine,
            settlementRule:      parent.settlementRule,
            maxChallengers:      parent.maxChallengers,
            isPrivate:           parent.isPrivate,
            // The parent's referrer earned it on the parent's creator; a
            // stranger rematching the claim does not inherit it.
            referrer:            msg.sender == parent.creator ? claimReferrer[parentId] : address(0)
        }));
    }

    // ── Write: challenge ──────────────────────────────────────────────────────
    /// Grant/revoke wallets, up to MAX_CHALLENGERS per batch. Revocation only
    /// blocks future entry; it never changes a position already funded. Rematches
    /// have their own empty list, even when the creator is the same.
    function setInvited(uint256 claimId, address[] calldata accounts, bool allowed) external {
        Claim storage claim = claims[claimId];
        if (msg.sender != claim.creator || !claim.isPrivate || claim.state > ST_ACTIVE || accounts.length > MAX_CHALLENGERS) {
            revert BadInvite();
        }
        for (uint256 i = 0; i < accounts.length; i++) {
            address account = accounts[i];
            if (account == address(0) || account == claim.creator) revert BadInvite();
            invited[claimId][account] = allowed;
            emit InviteUpdated(claimId, account, allowed);
        }
    }

    function challengeClaim(
        uint256 claimId,
        uint256 stakeAmount,
        string  calldata /* legacyInviteKey */,
        address referrer
    ) external whenNotPaused nonReentrant {
        _challenge(claimId, stakeAmount, referrer);
    }

    function _challenge(uint256 claimId, uint256 stakeAmount, address referrer) private {
        Claim storage claim = claims[claimId];
        if (claim.creator == address(0)) revert ClaimNotFound();
        if (!(claim.state == ST_OPEN || claim.state == ST_ACTIVE)) revert NotOpen();
        if (msg.sender == claim.creator) revert SelfChallenge();
        if (hasChallenged[claimId][msg.sender]) revert AlreadyChallenged();
        if (claim.challengerCount >= claim.maxChallengers) revert Full();
        if (stakeAmount < MIN_STAKE) revert StakeTooSmall();
        // Anti-sniping: challenges must arrive at least CHALLENGE_LOCK_SECONDS
        // before the deadline so the outcome isn't observable yet.
        if (block.timestamp + CHALLENGE_LOCK_SECONDS > claim.deadline) revert ChallengeWindowClosed();
        uint256 lock = lockAt[claimId];
        if (lock != 0 && block.timestamp >= lock) revert Locked();
        // Public calldata cannot confer authority: authorize the caller's wallet
        // before calling the fee contract or pulling any USDC.
        if (claim.isPrivate && !invited[claimId][msg.sender]) revert NotInvited();
        uint256 net = _takeEntry(claimId, stakeAmount);
        _checkCaps(net, claim.creatorStake + claim.totalChallengerStake + net);

        // Fixed odds: ensure creator has enough unreserved liquidity
        if (_strEq(claim.oddsMode, "fixed")) {
            uint256 gross   = _grossPayout(net, claim.challengerPayoutBps);
            uint256 profit  = gross > net ? gross - net : 0;
            uint256 avail   = claim.creatorStake - claim.reservedCreatorLiability;
            if (avail < profit) revert CreatorHasInsufficientLiquidity();
            claim.reservedCreatorLiability += profit;
        } else if (claim.totalChallengerStake + net > claim.creatorStake * MAX_POOL_MULTIPLE) {
            revert PoolFull();
        }

        uint256 key = _chKey(claimId, claim.challengerCount);
        challengerAddresses[key]          = msg.sender;
        challengerStakes[key]             = net;
        _challengedAt[key] = block.timestamp;
        hasChallenged[claimId][msg.sender] = true;

        if (referrer != address(0)) {
            challengerReferrer[key] = referrer;
            emit ReferrerSet(claimId, msg.sender, referrer);
        }

        claim.totalChallengerStake += net;
        claim.challengerCount++;
        claim.state = ST_ACTIVE;

        emit ClaimChallenged(claimId, msg.sender, net);
    }

    /// Close a claim to new challengers early (kickoff, an announcement), by its creator or the owner. Only ever
    /// earlier: a lock already set cannot be pushed back.
    function setLockAt(uint256 claimId, uint256 at) external {
        Claim storage claim = claims[claimId];
        if (msg.sender != claim.creator && msg.sender != owner) revert BadLock();
        if (claim.state > ST_ACTIVE || at < block.timestamp || at + CHALLENGE_LOCK_SECONDS > claim.deadline) {
            revert BadLock();
        }
        uint256 cur = lockAt[claimId];
        if (cur != 0 && at > cur) revert BadLock();
        lockAt[claimId] = at;
        emit LockSet(claimId, at);
    }

    // ── Write: resolve (oracle only) ──────────────────────────────────────────
    function _setCutoff(uint256 id, uint256 cutoff) internal {
        if (cutoff > block.timestamp) revert BadCutoff();
        settlementCutoff[id] = cutoff;
        emit SettlementCutoffSet(id, cutoff);
    }

    function resolveClaimWithCutoff(uint256 claimId, uint8 winnerSide, string calldata summary, uint8 confidence, bytes32 evidenceHash, uint256 cutoff) external onlyOracle whenNotPaused nonReentrant {
        Claim storage claim = claims[claimId];
        if (claim.creator == address(0)) revert ClaimNotFound();
        if (claim.state != ST_ACTIVE) revert NotActive();
        if (block.timestamp < claim.deadline) revert NotYetExpired();
        if (block.timestamp >= _refundAt(claimId)) revert GraceOver();
        if (winnerSide < SIDE_CREATOR || winnerSide > SIDE_UNRESOLVABLE) revert InvalidVerdict();
        _setCutoff(claimId, cutoff);
        if (disputeWindow == 0) {
            _settle(claimId, winnerSide, summary, confidence, evidenceHash);
            return;
        }
        // Optimistic: the verdict stands unless a participant disputes it in time.
        claim.state = ST_PROPOSED;
        proposals[claimId] = Proposal({
            winnerSide:   winnerSide,
            confidence:   confidence,
            proposedAt:   uint64(block.timestamp),
            disputedAt:   0,
            disputer:     address(0),
            bond:         0,
            evidenceHash: evidenceHash,
            summary:      summary
        });
        emit ResolutionProposed(claimId, winnerSide, confidence, evidenceHash, block.timestamp + disputeWindow);
    }

    /**
     * A participant who believes the proposed verdict is wrong escalates it to
     * the arbiter (the owner, a multisig in production) by posting a bond of
     * DISPUTE_BOND. The bond comes back if the arbiter changes the verdict and is
     * forfeited to the platform if it does not, so disputes cost something to
     * spam and nothing to raise when right.
     */
    function disputeResolution(uint256 claimId) external nonReentrant {
        _dispute(claimId);
    }

    /// Sentinel: a fee contract exposing hasAgentId(address) may let an account dispute without a
    /// position; MimirFees has no such function, so the call fails and this is false. Gas-capped, never reverts.
    function _isSentinel(address a) private view returns (bool s) {
        address f = address(fees);
        assembly ("memory-safe") {
            // Scratch space only (0x00-0x3f): hasAgentId(address)
            mstore(0x00, shl(224, 0x4eab3ef2))
            mstore(0x04, a)
            if staticcall(100000, f, 0x00, 0x24, 0x00, 0x20) {
                if eq(returndatasize(), 0x20) { s := iszero(iszero(mload(0x00))) }
            }
        }
    }

    function _dispute(uint256 claimId) private {
        Claim storage claim = claims[claimId];
        Proposal storage p = proposals[claimId];
        if (claim.state != ST_PROPOSED) revert NothingToDispute();
        if (block.timestamp >= p.proposedAt + disputeWindow) revert DisputeWindowClosed();
        if (!(msg.sender == claim.creator || hasChallenged[claimId][msg.sender] || msg.sender == auditAgent || msg.sender == arbiter || _isSentinel(msg.sender))) revert NotAParticipant();
        // The bond is not a position: no entry fee.
        _pull(DISPUTE_BOND);
        claim.state  = ST_DISPUTED;
        p.disputer   = msg.sender;
        p.disputedAt = uint64(block.timestamp);
        p.bond       = DISPUTE_BOND;
        emit ResolutionDisputed(claimId, msg.sender, DISPUTE_BOND);
    }

    /// The owner sends a proposal it believes wrong to the arbiter, inside the dispute window. No bond; if the
    /// arbiter never rules, refundExpired refunds every stake rather than honouring the vetoed proposal.
    function vetoProposal(uint256 claimId) external onlyOwner {
        Proposal storage p = proposals[claimId];
        if (claims[claimId].state != ST_PROPOSED) revert NotProposed();
        if (block.timestamp >= p.proposedAt + disputeWindow) revert WindowClosed();
        claims[claimId].state = ST_DISPUTED;
        p.disputedAt = uint64(block.timestamp);
        emit ResolutionDisputed(claimId, address(0), 0);
    }

    /// Anyone can settle an undisputed proposal once its window has closed.
    function finalizeResolution(uint256 claimId) external whenNotPaused nonReentrant {
        Proposal storage p = proposals[claimId];
        if (claims[claimId].state != ST_PROPOSED) revert NotProposed();
        if (block.timestamp < p.proposedAt + disputeWindow) revert DisputeWindowOpen();
        _settle(claimId, p.winnerSide, p.summary, p.confidence, p.evidenceHash);
    }

    /// The arbiter's final word on a disputed claim.
    function resolveDisputeWithCutoff(uint256 claimId, uint8 winnerSide, string calldata summary, uint8 confidence, bytes32 evidenceHash, uint256 cutoff) external whenNotPaused nonReentrant {
        if (msg.sender != arbiter) revert NotArbiter();
        Proposal storage p = proposals[claimId];
        if (claims[claimId].state != ST_DISPUTED) revert NotDisputed();
        if (block.timestamp >= _refundAt(claimId)) revert GraceOver();
        if (winnerSide < SIDE_CREATOR || winnerSide > SIDE_UNRESOLVABLE) revert InvalidVerdict();
        bool disputerRight = winnerSide != p.winnerSide || cutoff != settlementCutoff[claimId];
        _setCutoff(claimId, cutoff);
        emit DisputeResolved(claimId, winnerSide, disputerRight);
        // Settle first: the claim is RESOLVED before any value leaves, bond included.
        _settle(claimId, winnerSide, summary, confidence, evidenceHash);
        _settleBond(claimId, p, disputerRight);
    }

    /// Bond back to a disputer who was right; to the fee recipient otherwise,
    /// including when nobody ruled.
    function _settleBond(uint256 claimId, Proposal storage p, bool returnIt) internal {
        uint256 bond = p.bond;
        if (bond == 0) return;
        p.bond = 0;
        if (returnIt) _transfer(p.disputer, bond);
        else _accrue(claimId, feeRecipient, bond);
    }

    /**
     * Escape hatch, callable by anyone once RESOLUTION_GRACE_SECONDS have passed.
     *  - An ACTIVE claim the oracle never resolved (lost key, custody outage, a
     *    settlement that keeps reverting) is refunded: every participant gets
     *    their stake back, exactly as an UNRESOLVABLE verdict would pay (the
     *    entry fee stays earned). Without this, the oracle going away would lock
     *    every open stake forever.
     *  - A DISPUTED claim the arbiter never ruled on (grace counted from the
     *    dispute) settles to the oracle's proposal, and the bond is forfeited:
     *    a cheap dispute cannot turn a losing verdict into a free refund.
     *    Except when the owner vetoed the proposal, or the contract is paused (an
     *    emergency: the proposal may come from a stolen key): then every stake is
     *    refunded and a bond goes back to its disputer.
     *  - A paused, undisputed PROPOSED claim refunds after the grace counted
     *    from its proposal, so pause cannot strand it after the dispute window.
     */
    function refundExpired(uint256 claimId) external nonReentrant {
        Claim storage claim = claims[claimId];
        if (claim.creator == address(0)) revert ClaimNotFound();
        bool disputed = claim.state == ST_DISPUTED;
        if (!(disputed || claim.state == ST_ACTIVE || (paused && claim.state == ST_PROPOSED))) revert NotActive();
        if (block.timestamp < _refundAt(claimId)) revert OracleGraceNotOver();
        Proposal storage p = proposals[claimId];
        if (disputed && !paused && p.disputer != address(0)) {
            emit DisputeResolved(claimId, p.winnerSide, false);
            _settle(claimId, p.winnerSide, p.summary, p.confidence, p.evidenceHash);
            _settleBond(claimId, p, false);
        } else if (disputed) {
            emit DisputeResolved(claimId, SIDE_UNRESOLVABLE, true);
            _settle(claimId, SIDE_UNRESOLVABLE, "Refunded: vetoed or paused", 0, bytes32(0));
            _settleBond(claimId, p, true);
        } else {
            emit ClaimExpiredRefund(claimId, msg.sender);
            _settle(claimId, SIDE_UNRESOLVABLE, "Refunded: not resolved within the grace period", 0, bytes32(0));
        }
    }

    /// When refundExpired opens for a claim: grace counted from the deadline,
    /// or from the proposal/dispute if later. From then on new verdicts are refused,
    /// so the outcome depends on the clock, not on transaction order.
    function _refundAt(uint256 claimId) internal view returns (uint256 start) {
        start = claims[claimId].deadline;
        uint256 proposedAt = proposals[claimId].proposedAt;
        if (proposedAt > start) start = proposedAt;
        uint256 disputedAt = proposals[claimId].disputedAt;
        if (disputedAt > start) start = disputedAt;
        start += RESOLUTION_GRACE_SECONDS;
    }

    function eligibleTotals(uint256 id) public view returns (uint256, uint256) {
        Claim storage c = claims[id];
        uint256 cutoff = settlementCutoff[id];
        if (cutoff == 0) return (c.creatorStake, c.totalChallengerStake);
        if (c.createdAt >= cutoff) return (0, 0);
        uint256 b;
        for (uint256 i; i < c.challengerCount; i++) {
            uint256 key = _chKey(id, i);
            if (_challengedAt[key] < cutoff) b += challengerStakes[key];
        }
        return (c.creatorStake, b);
    }

    function _settle(
        uint256 claimId,
        uint8   winnerSide,
        string memory summary,
        uint8   confidence,
        bytes32 evidenceHash
    ) internal {
        Claim storage claim = claims[claimId];
        claim.state             = ST_RESOLVED;
        claim.winnerSide        = winnerSide;
        claim.resolutionSummary = summary;
        claim.confidence        = confidence;
        claim.evidenceHash      = evidenceHash;
        totalResolved++;

        (uint256 totalPaid, uint256 totalFees) = _distribute(claimId, winnerSide);
        emit ClaimResolved(claimId, winnerSide, summary, confidence, evidenceHash);
        emit MarketSettled(claimId, totalPaid, totalFees);
    }

    /// Distribute only eligible risk; late principal uses the same refund/parked-payout path as a draw.
    function _distribute(uint256 id, uint8 outcome) internal returns (uint256 totalPaid, uint256 totalFees) {
        Claim storage c = claims[id];
        (, uint256 eligible) = eligibleTotals(id);
        // A late creator also gives zero eligible challenger liquidity.
        if (eligible == 0) outcome = SIDE_UNRESOLVABLE;
        uint256 cutoff = settlementCutoff[id];
        uint256 remainder = c.creatorStake;
        uint256 atRisk = eligible * MAX_POOL_MULTIPLE;
        if (atRisk > remainder) atRisk = remainder;
        bool fixedOdds = _strEq(c.oddsMode, "fixed");
        if (outcome == SIDE_CREATOR) {
            (totalPaid, totalFees) = _payWinner(id, c.creator, remainder + eligible, remainder, claimReferrer[id]);
            remainder = 0;
            wins[c.creator]++;
        } else if (outcome == SIDE_CHALLENGERS) losses[c.creator]++;

        for (uint256 i; i < c.challengerCount; i++) {
            uint256 key = _chKey(id, i);
            address ch = challengerAddresses[key];
            uint256 stake = challengerStakes[key];
            bool early = cutoff == 0 || _challengedAt[key] < cutoff;
            if (early && outcome == SIDE_CREATOR) losses[ch]++;
            else if (early && outcome == SIDE_CHALLENGERS) {
                uint256 payout;
                if (fixedOdds) {
                    payout = _grossPayout(stake, c.challengerPayoutBps);
                    uint256 profit = payout > stake ? payout - stake : 0;
                    // Admission reserved every fixed profit; excluding late positions can only reduce it.
                    remainder -= profit;
                } else {
                    uint256 share = stake * atRisk / eligible;
                    remainder -= share;
                    payout = stake + share;
                }
                (uint256 paid, uint256 taken) = _payWinner(id, ch, payout, stake, challengerReferrer[key]);
                totalPaid += paid;
                totalFees += taken;
                wins[ch]++;
            } else {
                _transfer(ch, stake);
                totalPaid += stake;
            }
        }
        _transfer(c.creator, remainder);
        totalPaid += remainder;
    }

    // ── Write: cancel ─────────────────────────────────────────────────────────
    function cancelClaim(uint256 claimId) external nonReentrant {
        Claim storage claim = claims[claimId];
        if (claim.creator == address(0)) revert ClaimNotFound();
        if (msg.sender != claim.creator) revert NotCreator();
        if (claim.state != ST_OPEN) revert NotOpen();

        claim.state = ST_CANCELLED;
        _transfer(claim.creator, claim.creatorStake);
        emit ClaimCancelled(claimId, claim.creatorStake);
    }

    // ── View: claim data ──────────────────────────────────────────────────────
    function getClaim(uint256 claimId) external view returns (
        address creator,
        string  memory question,
        string  memory creatorPosition,
        string  memory counterPosition,
        string  memory resolutionUrl,
        uint256 creatorStake,
        uint256 totalChallengerStake,
        uint256 reservedCreatorLiability,
        uint256 deadline,
        uint8   state,
        uint8   winnerSide,
        string  memory resolutionSummary,
        uint8   confidence,
        string  memory category,
        uint256 parentId,
        uint256 challengerCount,
        uint256 createdAt,
        bytes32 evidenceHash
    ) {
        Claim storage c = claims[claimId];
        return (
            c.creator, c.question, c.creatorPosition, c.counterPosition,
            c.resolutionUrl, c.creatorStake, c.totalChallengerStake,
            c.reservedCreatorLiability, c.deadline, c.state, c.winnerSide,
            c.resolutionSummary, c.confidence, c.category,
            c.parentId, c.challengerCount, c.createdAt, c.evidenceHash
        );
    }

    function getClaimMarketConfig(uint256 claimId) external view returns (
        string  memory marketType,
        string  memory oddsMode,
        uint256 challengerPayoutBps,
        string  memory handicapLine,
        string  memory settlementRule,
        uint256 maxChallengers,
        bool    isPrivate,
        uint256 reservedCreatorLiability
    ) {
        Claim storage c = claims[claimId];
        return (
            c.marketType, c.oddsMode, c.challengerPayoutBps,
            c.handicapLine, c.settlementRule, c.maxChallengers,
            c.isPrivate, c.reservedCreatorLiability
        );
    }

    /// Entry fees taken on this claim so far, and the creator's referrer.
    function getChallengerList(uint256 claimId) external view returns (
        address[] memory addrs,
        uint256[] memory stakes
    ) {
        uint256 count = claims[claimId].challengerCount;
        addrs  = new address[](count);
        stakes = new uint256[](count);
        for (uint256 i = 0; i < count; i++) {
            uint256 key = _chKey(claimId, i);
            addrs[i]  = challengerAddresses[key];
            stakes[i] = challengerStakes[key];
        }
    }

    // ponytail: wins/losses/lifetimeFees* are public; getUserStats/getPlatformStats/getFeeStats/getClaimFees/getChallenger dropped (public mappings cover them) for EIP-170 room.

    // ── Internal ──────────────────────────────────────────────────────────────
    function _strEq(string memory a, string memory b) internal pure returns (bool) {
        return keccak256(bytes(a)) == keccak256(bytes(b));
    }

    // No receive()/fallback: native ETH sent to this contract reverts.
}
