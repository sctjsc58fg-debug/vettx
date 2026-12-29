-- AlterEnum: add native TRON asset
ALTER TYPE "AssetCode" ADD VALUE IF NOT EXISTS 'TRX';
