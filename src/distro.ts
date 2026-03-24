import {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  sendAndConfirmTransaction,
  LAMPORTS_PER_SOL,
  SystemProgram,
  ComputeBudgetProgram,
} from '@solana/web3.js';
import {
  TOKEN_PROGRAM_ID,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountInstruction,
  AccountLayout,
  createTransferInstruction,
  getMint,
} from '@solana/spl-token';
import * as fs from 'fs';
import * as path from 'path';
import * as dotenv from 'dotenv';

dotenv.config();

const RPC_URL = process.env.RPC_URL1 || '';

const MAX_RETRIES = 5;  // Max retry attempts

// Utility retry function to handle retries on failure
async function retry(fn: Function, retries: number = MAX_RETRIES, delay: number = 1000): Promise<any> {
  let attempts = 0;
  while (attempts < retries) {
    try {
      return await fn();
    } catch (error) {
      attempts++;
      if (attempts >= retries) {
        throw error;
      }
      console.error(`Attempt ${attempts} failed. Retrying...`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

// Read keypair from JSON file
function readKeypair(filePath: string): Keypair {
  const keypairData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  return Keypair.fromSecretKey(Uint8Array.from(keypairData));
}

// Create 5 new keypairs and save them, but don't overwrite existing ones
function createNewKeypairs(): Keypair[] {
  const newKeypairs: Keypair[] = [];
  const distroDir = path.join(__dirname, 'distro');

  if (!fs.existsSync(distroDir)) {
    fs.mkdirSync(distroDir);
  }

  let currentIndex = 1;
  while (newKeypairs.length < 5) {
    const keypairPath = path.join(distroDir, `keypair${currentIndex}.json`);
    if (!fs.existsSync(keypairPath)) {
      const keypair = Keypair.generate();
      newKeypairs.push(keypair);
      fs.writeFileSync(keypairPath, JSON.stringify(Array.from(keypair.secretKey)));
      console.log(`Saved new keypair to ${keypairPath}`);
    }
    currentIndex++;
  }

  return newKeypairs;
}

// Function to transfer SOL to multiple wallets in a single transaction
async function transferSolBatch(
  connection: Connection,
  senderKeypair: Keypair,
  recipientKeypairs: Keypair[],
  amountLamports: number
) {
  const instructions: TransactionInstruction[] = recipientKeypairs.map(recipientKeypair => {
    return SystemProgram.transfer({
      fromPubkey: senderKeypair.publicKey,
      toPubkey: recipientKeypair.publicKey,
      lamports: amountLamports,
    });
  });

  instructions.unshift(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1000000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000000 })
  );

  const transaction = new Transaction().add(...instructions);

  try {
    const signature = await sendAndConfirmTransaction(connection, transaction, [senderKeypair]);
    console.log(`Transferred ${amountLamports / LAMPORTS_PER_SOL} SOL to ${recipientKeypairs.length} wallets: ${signature}`);
    return signature;
  } catch (error) {
    console.error(`SOL batch transfer failed: ${error}`);
    throw error;  // Throw error if it fails, so it retries
  }
}

// Function to create token accounts and transfer tokens in one transaction
async function createTokenAccountsAndTransfer(
  connection: Connection,
  senderKeypair: Keypair,
  mintPublicKey: PublicKey,
  recipientKeypairs: Keypair[],
  tokenAccountInfo: { pubkey: PublicKey },
  distributionAmounts: BigInt[]
) {
  const instructions: TransactionInstruction[] = [];

  for (let i = 0; i < recipientKeypairs.length; i++) {
    const recipientKeypair = recipientKeypairs[i];
    const associatedTokenAccount = await PublicKey.findProgramAddress(
      [recipientKeypair.publicKey.toBuffer(), TOKEN_PROGRAM_ID.toBuffer(), mintPublicKey.toBuffer()],
      ASSOCIATED_TOKEN_PROGRAM_ID
    );
  
    instructions.push(
      createAssociatedTokenAccountInstruction(
        senderKeypair.publicKey,
        associatedTokenAccount[0],
        recipientKeypair.publicKey,
        mintPublicKey,
        TOKEN_PROGRAM_ID,
        ASSOCIATED_TOKEN_PROGRAM_ID
      )
    );
  
    instructions.push(
      createTransferInstruction(
        tokenAccountInfo.pubkey,
        associatedTokenAccount[0],
        senderKeypair.publicKey,
        distributionAmounts[i] as bigint
      )
    );
  }

  instructions.unshift(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1000000 }),
    ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1000000 })
  );

  const transaction = new Transaction().add(...instructions);

  try {
    const signature = await sendAndConfirmTransaction(connection, transaction, [senderKeypair]);
    console.log(`Token accounts created and tokens transferred: ${signature}`);
    return signature;
  } catch (error) {
    console.error(`Failed to create token accounts and transfer tokens: ${error}`);
    throw error;  // Throw error so it can retry
  }
}

// Function to distribute tokens
async function distributeTokens() {
  const connection = new Connection(RPC_URL, 'processed');
  const keypairsDir = path.join(__dirname, 'keypairs');
  const keypairFiles = fs.readdirSync(keypairsDir).filter(file => file.endsWith('.json'));

  if (keypairFiles.length === 0) {
    console.error('No keypair files found in keypairs directory.');
    process.exit(1);
  }

  for (const keypairFile of keypairFiles) {
    const senderKeypair = readKeypair(path.join(keypairsDir, keypairFile));
    const senderPublicKey = senderKeypair.publicKey;

    console.log(`Processing sender: ${senderPublicKey.toBase58()}`);

    const tokenAccounts = await connection.getTokenAccountsByOwner(senderPublicKey, {
      programId: TOKEN_PROGRAM_ID,
    });

    if (tokenAccounts.value.length === 0) {
      console.error(`No token accounts found for ${senderPublicKey.toBase58()}`);
      continue;
    }

    for (const tokenAccountInfo of tokenAccounts.value) {
      const accountData = AccountLayout.decode(tokenAccountInfo.account.data);
      const mintPublicKey = new PublicKey(accountData.mint);
      const mintInfo = await getMint(connection, mintPublicKey);
      const decimals = mintInfo.decimals;

      const rawTokenAmount = Number(accountData.amount);
      const tokenAmount = rawTokenAmount / Math.pow(10, decimals);

      console.log(`Token amount (adjusted for decimals): ${tokenAmount}`);

      if (tokenAmount > 10000) {
        const newKeypairs = createNewKeypairs();

        // First transfer 0.0015 SOL to all new keypairs with retry only on failure
        const solAmount = 0.0015 * LAMPORTS_PER_SOL;
        await retry(async () => {
          await transferSolBatch(connection, senderKeypair, newKeypairs, solAmount);
        });

        // Compute the amounts to transfer to each wallet based on the specified percentages
        const totalAmountToDistribute = tokenAmount * 0.99;
        const distributionPercentages = [20, 10, 20, 15, 25];
        const distributionAmounts = distributionPercentages.map(
          percentage => BigInt(Math.floor((totalAmountToDistribute * percentage * Math.pow(10, decimals)) / 100))
        );

        // Create token accounts and transfer tokens with retry only on failure
        await retry(async () => {
          await createTokenAccountsAndTransfer(
            connection,
            senderKeypair,
            mintPublicKey,
            newKeypairs,
            tokenAccountInfo,
            distributionAmounts
          );
        });
      }
    }
  }
}

distributeTokens().catch(err => {
  console.error(`Error in distributeTokens: ${err}`);
});
