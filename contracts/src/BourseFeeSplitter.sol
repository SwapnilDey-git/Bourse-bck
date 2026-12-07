// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

/// @title BourseFeeSplitter
/// @notice Collects Bourse's spot trading fees and splits them: 40% to the
///         Buybacks wallet, the rest to the Treasury wallet.
///
/// Traders' wallets send the 1% fee here (SPOT_FEE_ADDRESS) in one ordinary
/// ERC-20 transfer, exactly as they would to a wallet. Anyone may call
/// `split(token)`; it sends this contract's whole balance of that token to the
/// two fixed addresses. There is no owner, no admin, no withdraw and no
/// upgrade: the only place money can go is Buybacks or Treasury, so the key
/// that triggers the split needs no trust. To change an address or the share,
/// deploy a new splitter and point SPOT_FEE_ADDRESS at it.
///
/// Native ETH is refused (no receive/fallback), so none can get stuck here.
contract BourseFeeSplitter {
    /// Share of every split that goes to Buybacks, in basis points (40%).
    uint256 public constant BUYBACK_BPS = 4_000;
    uint256 private constant BPS = 10_000;

    address public immutable buybacks;
    address public immutable treasury;

    event Split(address indexed token, uint256 toBuybacks, uint256 toTreasury);

    error ZeroAddress();
    error SameAddress();
    error TransferFailed(address token, address to);

    constructor(address buybacks_, address treasury_) {
        if (buybacks_ == address(0) || treasury_ == address(0)) revert ZeroAddress();
        if (buybacks_ == treasury_) revert SameAddress();
        buybacks = buybacks_;
        treasury = treasury_;
    }

    /// @notice Sends this contract's whole balance of `token`: 40% to Buybacks,
    ///         the remainder (so nothing is left behind by rounding) to Treasury.
    ///         Does nothing when the balance is zero.
    function split(address token) external returns (uint256 toBuybacks, uint256 toTreasury) {
        uint256 balance = _balanceOf(token);
        if (balance == 0) return (0, 0);
        toBuybacks = (balance * BUYBACK_BPS) / BPS;
        toTreasury = balance - toBuybacks;
        // Logged first: if either transfer fails the whole call reverts, log included.
        emit Split(token, toBuybacks, toTreasury);
        if (toBuybacks != 0) _transfer(token, buybacks, toBuybacks);
        _transfer(token, treasury, toTreasury);
    }

    function _balanceOf(address token) private view returns (uint256) {
        (bool ok, bytes memory data) = token.staticcall(abi.encodeWithSelector(0x70a08231, address(this)));
        if (!ok || data.length < 32) revert TransferFailed(token, address(this));
        return abi.decode(data, (uint256));
    }

    /// ERC-20 transfer that also accepts tokens returning nothing (USDT-style)
    /// and rejects ones returning false.
    function _transfer(address token, address to, uint256 amount) private {
        if (token.code.length == 0) revert TransferFailed(token, to);
        (bool ok, bytes memory data) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amount));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed(token, to);
    }
}
