import {
  Connection,
  PublicKey,
  Keypair,
  Transaction,
  LAMPORTS_PER_SOL,
  SystemProgram,
} from "@solana/web3.js";
import * as fs from "fs";
import * as path from "path";
import dotenv from "dotenv";

dotenv.config();

const RPC_URL = process.env.RPC_URL || '';
const RECLAIM = process.env.RECLAIM || '';

const connection = new Connection(RPC_URL, "processed");

// Utility function to read keypairs from a JSON file
async function readKeypair(filePath: string): Promise<Keypair> {
  const keypairData = JSON.parse(fs.readFileSync(filePath, "utf8"));
  return Keypair.fromSecretKey(Uint8Array.from(keypairData));
}

// Transfer SOL from a keypair back to the reclaim wallet
async function transferSOL(keypair: Keypair, reclaimWallet: PublicKey): Promise<string> {
  // Fetch the updated balance
  const balance = await connection.getBalance(keypair.publicKey);
  if (balance > 0) {
    const transaction = new Transaction().add(
      SystemProgram.transfer({
        fromPubkey: keypair.publicKey,
        toPubkey: reclaimWallet,
        lamports: balance - 5000, // Leave some SOL for transaction fees
      })
    );
    const signature = await connection.sendTransaction(transaction, [keypair]);
    console.log(`Transferred ${balance / LAMPORTS_PER_SOL} SOL from ${keypair.publicKey.toBase58()} to reclaim wallet. Signature: ${signature}`);
    return signature;
  }
  return "";
}

// Process keypairs: transfer SOL
async function processKeypair(keypair: Keypair, reclaimWallet: PublicKey, signatures: string[]): Promise<void> {
  // Transfer SOL directly
  console.log(`Processing SOL transfer for wallet: ${keypair.publicKey.toBase58()}`);
  signatures.push(await transferSOL(keypair, reclaimWallet));
}

// Main function to transfer SOL from all keypairs in the `keypairs` and `distro` folders
async function transferAllSOL() {
  const reclaimWallet = new PublicKey(RECLAIM);
  const keypairFolders = ["keypairs", "distro"];
  let totalProcessed = 0;
  const signatures: string[] = [];

  for (const folder of keypairFolders) {
    const keypairDir = path.join(__dirname, folder);
    if (!fs.existsSync(keypairDir)) {
      console.log(`Folder ${keypairDir} not found, skipping.`);
      continue;
    }

    const keypairFiles = fs.readdirSync(keypairDir).filter((file) => file.endsWith(".json"));

    for (const keypairFile of keypairFiles) {
      const keypairPath = path.join(keypairDir, keypairFile);
      const keypair = await readKeypair(keypairPath);

      try {
        await processKeypair(keypair, reclaimWallet, signatures);
        totalProcessed++;
      } catch (error) {
        console.error(`Error processing keypair ${keypair.publicKey.toBase58()}: ${error}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 100)); // Delay for 100 milliseconds between keypair processing
    }
  }

  console.log(`Total keypairs processed: ${totalProcessed}`);

  // Confirm all transactions later
  for (const signature of signatures) {
    try {
      await connection.confirmTransaction(signature, "processed");
      console.log(`Confirmed transaction ${signature}`);
    } catch (error) {
      console.error(`Error confirming transaction ${signature}: ${error}`);
    }
  }
}

transferAllSOL().catch((error) => {
  console.error(`Error in transferAllSOL: ${error}`);
});
