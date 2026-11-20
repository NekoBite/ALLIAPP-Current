// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

/// @title Test USDT, for a dry run on BNB Chain TESTNET only. Worth nothing.
/// @notice A plain BEP-20 with 18 decimals, like USDT on BNB Smart Chain. Anyone can mint any amount to anyone:
///         it exists so the deposit watcher, sweeps and withdrawals can be tried end to end with fake money.
///         The bytecode in scripts/testnet.js is this file compiled with solc 0.8.28, optimizer on, 200 runs.
contract TestUSDT {
    string public constant name = "Test USDT (testnet, worthless)";
    string public constant symbol = "tUSDT";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    function mint(address to, uint256 value) external {
        totalSupply += value;
        balanceOf[to] += value;
        emit Transfer(address(0), to, value);
    }

    function transfer(address to, uint256 value) external returns (bool) {
        _move(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 a = allowance[from][msg.sender];
        if (a != type(uint256).max) {
            require(a >= value, "allowance");
            allowance[from][msg.sender] = a - value;
        }
        _move(from, to, value);
        return true;
    }

    function _move(address from, address to, uint256 value) private {
        require(balanceOf[from] >= value, "balance");
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }
}
