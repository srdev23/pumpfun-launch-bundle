import * as fs from 'fs';
import * as path from 'path';
import bs58 from 'bs58';

// Paths to the distro and keypair folders within the src folder
const distroPath = path.resolve(__dirname, './distro');
const keypairPath = path.resolve(__dirname, './keypairs');
const outputPath = path.resolve(__dirname, './keys.txt');

// Function to convert an array to a base58 string
const convertToBase58 = (keypair: number[]): string => {
  const buffer = Buffer.from(keypair);
  return bs58.encode(buffer);
};

// Function to read all JSON files in a folder and return their contents
const readKeypairsFromFolder = (folderPath: string): string[] => {
  if (!fs.existsSync(folderPath)) {
    console.error(`Folder not found: ${folderPath}`);
    return [];
  }

  const files = fs.readdirSync(folderPath);
  const keypairs: string[] = [];

  files.forEach((file) => {
    if (path.extname(file) === '.json') {
      const filePath = path.join(folderPath, file);
      const content = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (Array.isArray(content)) {
        const base58Keypair = convertToBase58(content);
        keypairs.push(base58Keypair);
      }
    }
  });

  return keypairs;
};

// Function to process both folders and save the keypairs to keys.txt
const processKeypairs = () => {
  const distroKeypairs = readKeypairsFromFolder(distroPath);
  const keypairKeypairs = readKeypairsFromFolder(keypairPath);

  const allKeypairs = [...distroKeypairs, ...keypairKeypairs];

  // Save the converted keypairs to keys.txt
  if (allKeypairs.length > 0) {
    fs.writeFileSync(outputPath, allKeypairs.join('\n'), 'utf8');
    console.log('Keypairs have been converted and saved to keys.txt');
  } else {
    console.log('No keypairs were found in the folders.');
  }
};

// Run the keypair processing
processKeypairs();
