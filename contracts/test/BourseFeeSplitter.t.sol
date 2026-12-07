// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {BourseFeeSplitter} from "../src/BourseFeeSplitter.sol";

// Plain Foundry tests (`forge test`), no forge-std: a failing check reverts.

contract MockToken {
    mapping(address => uint256) public balanceOf;
    bool public returnsNothing;
    bool public returnsFalse;

    constructor(bool nothing, bool false_) {
        returnsNothing = nothing;
        returnsFalse = false_;
    }

    function mint(address to, uint256 amount) external {
        balanceOf[to] += amount;
    }

    // Declared without a return value so it can mimic USDT; the return data is
    // written by hand in assembly.
    function transfer(address to, uint256 amount) external {
        require(balanceOf[msg.sender] >= amount, "balance");
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        if (returnsNothing) return;
        bool r = !returnsFalse;
        assembly {
            mstore(0, r)
            return(0, 32)
        }
    }
}

contract EthSender {
    function send(address to) external payable returns (bool ok) {
        (ok,) = to.call{value: msg.value}("");
    }
}

contract BourseFeeSplitterTest {
    address constant BUYBACKS = 0x8F511Ea992E10EDEad54E1067F2c89Fd59Da9224;
    address constant TREASURY = 0x5c0fFD44632a3e0da485A954762843A0BE00760d;

    BourseFeeSplitter splitter;
    MockToken usdg;

    function setUp() public {
        splitter = new BourseFeeSplitter(BUYBACKS, TREASURY);
        usdg = new MockToken(false, false);
    }

    function _eq(uint256 a, uint256 b, string memory what) private pure {
        require(a == b, what);
    }

    function test_SplitsFortySixty() public {
        usdg.mint(address(splitter), 1_000_000); // $1.00 at 6 dp
        (uint256 b, uint256 t) = splitter.split(address(usdg));
        _eq(b, 400_000, "returned buyback");
        _eq(t, 600_000, "returned treasury");
        _eq(usdg.balanceOf(BUYBACKS), 400_000, "buybacks balance");
        _eq(usdg.balanceOf(TREASURY), 600_000, "treasury balance");
        _eq(usdg.balanceOf(address(splitter)), 0, "nothing left behind");
    }

    function test_RoundingRemainderGoesToTreasury() public {
        usdg.mint(address(splitter), 7); // 7 * 0.4 = 2.8 -> 2 to buybacks
        splitter.split(address(usdg));
        _eq(usdg.balanceOf(BUYBACKS), 2, "buybacks floor");
        _eq(usdg.balanceOf(TREASURY), 5, "treasury remainder");
        _eq(usdg.balanceOf(address(splitter)), 0, "nothing left behind");
    }

    function test_OneUnit() public {
        usdg.mint(address(splitter), 1);
        splitter.split(address(usdg));
        _eq(usdg.balanceOf(BUYBACKS), 0, "buybacks gets 0");
        _eq(usdg.balanceOf(TREASURY), 1, "treasury gets 1");
    }

    function test_ZeroBalanceIsNoop() public {
        (uint256 b, uint256 t) = splitter.split(address(usdg));
        _eq(b + t, 0, "nothing moved");
    }

    function test_RepeatedSplitsAccumulate() public {
        usdg.mint(address(splitter), 500_000);
        splitter.split(address(usdg));
        usdg.mint(address(splitter), 250_000);
        splitter.split(address(usdg));
        _eq(usdg.balanceOf(BUYBACKS), 300_000, "buybacks total");
        _eq(usdg.balanceOf(TREASURY), 450_000, "treasury total");
    }

    function test_LargeAmountNoOverflow() public {
        uint256 big = type(uint256).max / 10_000;
        usdg.mint(address(splitter), big);
        splitter.split(address(usdg));
        _eq(usdg.balanceOf(BUYBACKS) + usdg.balanceOf(TREASURY), big, "all moved");
    }

    function test_TokenReturningNothing() public {
        MockToken usdt = new MockToken(true, false);
        usdt.mint(address(splitter), 100);
        splitter.split(address(usdt));
        _eq(usdt.balanceOf(BUYBACKS), 40, "buybacks");
        _eq(usdt.balanceOf(TREASURY), 60, "treasury");
    }

    function test_TokenReturningFalseReverts() public {
        MockToken bad = new MockToken(false, true);
        bad.mint(address(splitter), 100);
        try splitter.split(address(bad)) {
            revert("should have reverted");
        } catch {}
    }

    function test_NotATokenReverts() public {
        try splitter.split(address(0xBEEF)) {
            revert("should have reverted");
        } catch {}
    }

    function test_ConstructorRejectsZero() public {
        try new BourseFeeSplitter(address(0), TREASURY) {
            revert("zero buybacks accepted");
        } catch {}
        try new BourseFeeSplitter(BUYBACKS, address(0)) {
            revert("zero treasury accepted");
        } catch {}
    }

    function test_ConstructorRejectsSame() public {
        try new BourseFeeSplitter(BUYBACKS, BUYBACKS) {
            revert("same address accepted");
        } catch {}
    }

    function test_RefusesEth() public {
        EthSender s = new EthSender();
        bool ok = s.send{value: 1}(address(splitter));
        require(!ok, "ETH was accepted");
    }

    function test_AddressesFixed() public view {
        require(splitter.buybacks() == BUYBACKS, "buybacks");
        require(splitter.treasury() == TREASURY, "treasury");
        _eq(splitter.BUYBACK_BPS(), 4_000, "bps");
    }
}
