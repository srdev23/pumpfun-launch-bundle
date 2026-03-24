import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
  Connection,
} from "@solana/web3.js";
import {
  getAssociatedTokenAddress,
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getMint,
} from "@solana/spl-token";
import { bufferFromUInt64 } from "./utils";
import {
  GLOBAL,
  FEE_RECIPIENT,
  SYSTEM_PROGRAM_ID,
  RENT,
  PUMP_FUN_ACCOUNT,
  PUMP_FUN_PROGRAM,
  ASSOC_TOKEN_ACC_PROG,
} from "./constants";
import * as fs from "fs";
import * as path from "path";
import dotenv from "dotenv";
import promptSync from "prompt-sync";

dotenv.config();
const prompt = promptSync();

// Set up two connections: one for normal use, one for sending transactions
const RPC_URL = process.env.RPC_URL || '';
const STAKED_RPC = process.env.STAKED_RPC || '';

const connection = new Connection(RPC_URL, "processed");
const stakedConnection = new Connection(STAKED_RPC, "processed");

// Load mint address from .env
const MINT_ADDRESS = process.env.MINT || '';
const mint = new PublicKey(MINT_ADDRESS);

// Parameters for transactions
const microlamports = 500000;
const units = 500000;
const slippage = 10;

// Function to read the keypair from a JSON file
function readKeypair(filePath: string): Keypair {
  const keypairData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return Keypair.fromSecretKey(Uint8Array.from(keypairData));
}

// Helper function to read BigUint in little-endian format
function readBigUintLE(buffer: Buffer, offset: number, byteLength: number): bigint {
  let value = BigInt(0);
  for (let i = 0; i < byteLength; i++) {
    value += BigInt(buffer[offset + i]) << (BigInt(i) * BigInt(8));
  }
  return value;
}

// Function to get or create associated token account for a mint and owner
async function getTokenAccount(mint: PublicKey, owner: PublicKey): Promise<PublicKey> {
  return await getAssociatedTokenAddress(mint, owner, false, TOKEN_PROGRAM_ID, ASSOCIATED_TOKEN_PROGRAM_ID);
}

// Function to get token balance in normal tokens for a specific token account
async function getTokenBalance(tokenAccount: PublicKey): Promise<number> {
  try {
    const accountInfo = await connection.getParsedAccountInfo(tokenAccount);
    if (accountInfo.value && "parsed" in accountInfo.value.data) {
      const tokenAmount = (accountInfo.value.data as any).parsed.info.tokenAmount.uiAmount;
      return Number(tokenAmount);
    } else {
      return 0;
    }
  } catch (error) {
    console.error(`Error fetching token balance: ${error}`);
    throw error;
  }
}

// Function to get bonding curve and associated bonding curve (retrieved once)
async function getBondingCurveData(mint: PublicKey): Promise<{ bondingCurve: PublicKey, associatedBondingCurve: PublicKey }> {
  try {
    console.log("\n- Getting bonding curve data...");
    const mint_account = mint.toBuffer();

    const [bondingCurve] = PublicKey.findProgramAddressSync(
      [Buffer.from("bonding-curve"), mint_account],
      PUMP_FUN_PROGRAM
    );

    const [associatedBondingCurve] = PublicKey.findProgramAddressSync(
      [
        bondingCurve.toBuffer(),
        TOKEN_PROGRAM_ID.toBuffer(),
        mint.toBuffer(),
      ],
      ASSOCIATED_TOKEN_PROGRAM_ID
    );

    console.log(`Bonding Curve Address: ${bondingCurve.toBase58()}`);
    console.log(`Associated Bonding Curve Address: ${associatedBondingCurve.toBase58()}`);

    return { bondingCurve, associatedBondingCurve };
  } catch (error) {
    console.error(`Error fetching bonding curve data: ${error}`);
    throw error;
  }
}

// Function to get virtual reserves (fetched for each wallet)
async function getVirtualReserves(bondingCurve: PublicKey): Promise<{ virtualTokenReserves: number, virtualSolReserves: number }> {
  try {
    const bondingCurveInfo = await connection.getAccountInfo(bondingCurve);
    if (!bondingCurveInfo) throw new Error("Bonding curve account not found");

    const PUMP_CURVE_STATE_OFFSETS = {
      VIRTUAL_TOKEN_RESERVES: 0x08,
      VIRTUAL_SOL_RESERVES: 0x10,
    };

    const virtualTokenReserves = Number(readBigUintLE(
      bondingCurveInfo.data,
      PUMP_CURVE_STATE_OFFSETS.VIRTUAL_TOKEN_RESERVES,
      8
    ));
    const virtualSolReserves = Number(readBigUintLE(
      bondingCurveInfo.data,
      PUMP_CURVE_STATE_OFFSETS.VIRTUAL_SOL_RESERVES,
      8
    ));

    return { virtualTokenReserves, virtualSolReserves };
  } catch (error) {
    console.error(`Error fetching virtual reserves: ${error}`);
    throw error;
  }
}

// Function to get the token mint's decimals and adjust amount
async function getAdjustedTokenAmount(mint: PublicKey, amount: number): Promise<number> {
  try {
    const mintInfo = await getMint(connection, mint);
    return Math.floor(amount * Math.pow(10, mintInfo.decimals));  // Ensure integer conversion
  } catch (error) {
    console.error(`Error fetching adjusted token amount: ${error}`);
    throw error;
  }
}

// Function to send pump tokens for a wallet (without waiting for confirmation immediately)
const sendPumpTransaction = async (privateKey: Uint8Array, mint: PublicKey, amount: number, isBuy: boolean, bondingCurveData: { bondingCurve: PublicKey, associatedBondingCurve: PublicKey }): Promise<string | null> => {
  try {
    const userKeypair = Keypair.fromSecretKey(privateKey);
    const tokenAccount = await getTokenAccount(mint, userKeypair.publicKey);
    const tokenBalance = await getTokenBalance(tokenAccount);

    if (!isBuy && tokenBalance === 0) {
      console.log(`Wallet ${userKeypair.publicKey.toBase58()} has no tokens to sell.`);
      return null;
    }

    // Fetch virtual reserves for each wallet
    const reserves = await getVirtualReserves(bondingCurveData.bondingCurve);

    // Adjust the token amount for decimals
    const adjustedSwapAmount = Math.floor(await getAdjustedTokenAmount(mint, isBuy ? amount : tokenBalance));  // Ensure integer conversion
    const minSolOutput = Math.floor(adjustedSwapAmount * (1 - slippage / 100) * reserves.virtualSolReserves / reserves.virtualTokenReserves);

    // Adjust keys based on whether it's a buy or sell
    const keys = [
      { pubkey: GLOBAL, isSigner: false, isWritable: false },
      { pubkey: FEE_RECIPIENT, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: bondingCurveData.bondingCurve, isSigner: false, isWritable: true },
      { pubkey: bondingCurveData.associatedBondingCurve, isSigner: false, isWritable: true },
      { pubkey: tokenAccount, isSigner: false, isWritable: true },
      { pubkey: userKeypair.publicKey, isSigner: true, isWritable: true },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      {
        pubkey: isBuy ? TOKEN_PROGRAM_ID : ASSOC_TOKEN_ACC_PROG,
        isSigner: false, isWritable: false,
      },
      {
        pubkey: isBuy ? RENT : TOKEN_PROGRAM_ID,
        isSigner: false, isWritable: false,
      },
      { pubkey: PUMP_FUN_ACCOUNT, isSigner: false, isWritable: false },
      { pubkey: PUMP_FUN_PROGRAM, isSigner: false, isWritable: false },
    ];

    // Build data based on buy or sell
    const data = isBuy
      ? Buffer.concat([
          bufferFromUInt64("16927863322537952870"), // Buy operation code
          bufferFromUInt64(adjustedSwapAmount),      // Ensure integer values
          bufferFromUInt64(minSolOutput),            // Ensure integer values
        ])
      : Buffer.concat([
          bufferFromUInt64("12502976635542562355"), // Sell operation code
          bufferFromUInt64(adjustedSwapAmount),     // Ensure integer values
          bufferFromUInt64(minSolOutput),           // Ensure integer values
        ]);

    const instruction = new TransactionInstruction({
      keys,
      programId: PUMP_FUN_PROGRAM,
      data,
    });

    const transaction = new Transaction().add(instruction);

    // Add compute budget program instructions
    transaction.add(
      ComputeBudgetProgram.setComputeUnitLimit({ units }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: microlamports })
    );

    // Send transaction but don't wait for confirmation
    const signature = await stakedConnection.sendTransaction(transaction, [userKeypair], { skipPreflight: true });
    console.log(`Sent transaction for wallet ${userKeypair.publicKey.toBase58()} with signature: ${signature}`);
    return signature;
  } catch (error) {
    const err = error as Error;  // Cast to Error

    // Check for low SOL balance error
    if (err.message.includes("Transaction simulation failed: Attempt to debit an account but found no record of a prior credit") ||
        err.message.includes("Transaction simulation failed: Transaction results in an account (0) with insufficient funds for rent")) {
      console.error(`Low SOL Balance: ${Keypair.fromSecretKey(privateKey).publicKey.toBase58()}`);
    } else {
      // Log all other errors
      console.error(`Error ${isBuy ? 'buying' : 'selling'} tokens for ${privateKey.toString()}:`, err.message);
    }
    return null;
  }
};

// Helper function to introduce a delay
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function distributeSwapTokens(isBuy: boolean) {
  try {
    const distroDir = path.join(__dirname, 'distro');
    const keypairFiles = fs.readdirSync(distroDir).filter(file => file.endsWith('.json'));

    if (keypairFiles.length === 0) {
      console.error('No keypair files found in distro directory.');
      return;
    }

    // Get bonding curve data once before swapping from wallets
    const bondingCurveData = await getBondingCurveData(mint);

    let totalTokens = 0;
    let walletsWithBalance = 0;
    const walletsWithTokens: { keypair: Keypair, tokenBalance: number }[] = [];
    const signatures: (string | null)[] = [];

    for (const keypairFile of keypairFiles) {
      const keypairPath = path.join(distroDir, keypairFile);
      const keypair = readKeypair(keypairPath);

      const tokenAccount = await getTokenAccount(mint, keypair.publicKey);
      const tokenBalance = await getTokenBalance(tokenAccount);

      if (tokenBalance > 0 || isBuy) {
        walletsWithTokens.push({ keypair, tokenBalance });
        totalTokens += tokenBalance;
        walletsWithBalance++;
      }
    }

    console.log(`Total wallets with balance: ${walletsWithBalance}`);
    console.log(`Available Total Tokens: ${totalTokens}`);

    const swapWalletCount = prompt('How many wallets need to be swapped?: ');
    const numWalletsToSwap = parseInt(swapWalletCount, 10);

    if (isNaN(numWalletsToSwap) || numWalletsToSwap <= 0) {
      console.log('Invalid input. Please enter a valid number.');
      return;
    }

    // Send each transaction with a 1-second delay between them, store the signatures
    for (let i = 0; i < Math.min(numWalletsToSwap, walletsWithTokens.length); i++) {
      const wallet = walletsWithTokens[i];
      const signature = await sendPumpTransaction(wallet.keypair.secretKey, mint, wallet.tokenBalance, isBuy, bondingCurveData);
      signatures.push(signature);

      if (i < numWalletsToSwap - 1) { // Add delay only if it's not the last wallet
        console.log(`Waiting 1 second before processing the next wallet...`);
        await delay(500); // 500 milli second delay
      }
    }

    // Confirm all the transactions after they have been sent
    for (const signature of signatures) {
      if (signature) {
        try {
          await stakedConnection.confirmTransaction(signature, "processed");
          console.log(`Transaction confirmed for signature: ${signature}`);
        } catch (err) {
          console.error(`Error confirming transaction with signature ${signature}:`, err);
        }
      }
    }

    console.log(`Completed ${isBuy ? 'buying' : 'selling'} from ${numWalletsToSwap} wallets.`);
  } catch (error) {
    console.error(`Error in distributeSwapTokens: ${error}`);
  }
}

// Trigger either buy or sell based on user input
const isBuyPrompt = prompt('Do you want to Buy (b) or Sell (s) tokens?: ');
const isBuy = isBuyPrompt.toLowerCase() === 'b';

distributeSwapTokens(isBuy).catch(err => {
  console.error(`Unhandled error in distributeSwapTokens: ${err}`);
});

