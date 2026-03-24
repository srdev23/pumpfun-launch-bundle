import {
    Connection,
    PublicKey,
    Keypair,
    Transaction,
    sendAndConfirmTransaction,
  } from '@solana/web3.js';
  import {
    TOKEN_PROGRAM_ID,
    createBurnCheckedInstruction,
    createCloseAccountInstruction,
    getAccount,
    getMint,
  } from '@solana/spl-token';
  import * as fs from 'fs';
  import * as path from 'path';
  import dotenv from 'dotenv';
  
  dotenv.config();
  
  const RPC_URL = process.env.RPC_URL || '';
  
  const connection = new Connection(RPC_URL, 'processed');
  
  // Utility function to read keypairs from a JSON file
  async function readKeypair(filePath: string): Promise<Keypair> {
    const keypairData = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Keypair.fromSecretKey(Uint8Array.from(keypairData));
  }
  
  // Get all token accounts associated with a wallet
  async function getTokenAccounts(publicKey: PublicKey): Promise<PublicKey[]> {
    const tokenAccounts = await connection.getTokenAccountsByOwner(publicKey, {
      programId: TOKEN_PROGRAM_ID,
    });
    return tokenAccounts.value.map((acc) => acc.pubkey);
  }
  
  // Close token account if empty
  async function closeEmptyTokenAccount(keypair: Keypair, tokenAccount: PublicKey): Promise<string> {
    const transaction = new Transaction().add(
      createCloseAccountInstruction(tokenAccount, keypair.publicKey, keypair.publicKey)
    );
    const signature = await sendAndConfirmTransaction(connection, transaction, [keypair]);
    console.log(`Closed empty token account ${tokenAccount.toBase58()} for keypair ${keypair.publicKey.toBase58()}. Signature: ${signature}`);
    return signature;
  }
  
  // Burn tokens and close the token account if balance is below 100
  async function burnAndCloseTokenAccount(
    keypair: Keypair,
    tokenAccount: PublicKey,
    mintPublicKey: PublicKey,
    decimals: number,
    balance: number
  ): Promise<string> {
    const burnAmount = BigInt(Math.floor(balance * Math.pow(10, decimals)));
  
    const transaction = new Transaction().add(
      createBurnCheckedInstruction(tokenAccount, mintPublicKey, keypair.publicKey, burnAmount, decimals),
      createCloseAccountInstruction(tokenAccount, keypair.publicKey, keypair.publicKey)
    );
  
    const signature = await sendAndConfirmTransaction(connection, transaction, [keypair]);
    console.log(`Burned tokens and closed account ${tokenAccount.toBase58()} for keypair ${keypair.publicKey.toBase58()}. Signature: ${signature}`);
    return signature;
  }
  
  // Process each keypair
  async function processKeypair(keypair: Keypair): Promise<void> {
    const tokenAccounts = await getTokenAccounts(keypair.publicKey);
  
    for (const tokenAccount of tokenAccounts) {
      try {
        const account = await getAccount(connection, tokenAccount);
        const mintInfo = await getMint(connection, account.mint);
        const decimals = mintInfo.decimals;
        const balance = Number(account.amount) / Math.pow(10, decimals);
  
        if (balance === 0) {
          // Close empty token account
          await closeEmptyTokenAccount(keypair, tokenAccount);
        } else if (balance < 100) {
          // Burn and close token account
          await burnAndCloseTokenAccount(keypair, tokenAccount, account.mint, decimals, balance);
        } else {
          console.log(`Token account ${tokenAccount.toBase58()} has a balance of ${balance}, no action needed.`);
        }
      } catch (error) {
        console.error(`Error processing token account ${tokenAccount.toBase58()}: ${error}`);
      }
    }
  }
  
  // Process keypairs in batches of 10 concurrently
  async function processKeypairsBatch(keypairPaths: string[]): Promise<void> {
    const keypairPromises = keypairPaths.map(async (keypairPath) => {
      const keypair = await readKeypair(keypairPath);
      await processKeypair(keypair);
    });
  
    await Promise.all(keypairPromises);
  }
  
  // Main function to process all keypairs in the distro folder in batches of 10
  async function burnAndCloseAccounts() {
    const distroDir = path.join(__dirname, 'distro');
    const keypairFiles = fs.readdirSync(distroDir).filter((file) => file.endsWith('.json'));
    const batchSize = 10;
  
    for (let i = 0; i < keypairFiles.length; i += batchSize) {
      const keypairBatch = keypairFiles.slice(i, i + batchSize).map((file) => path.join(distroDir, file));
      console.log(`Processing batch of ${keypairBatch.length} wallets...`);
      await processKeypairsBatch(keypairBatch);
    }
  }
  
  burnAndCloseAccounts().catch((error) => {
    console.error(`Error in burnAndCloseAccounts: ${error}`);
  });
  