import mongoose from 'mongoose';
import logger from '../utils/logger.js';
import * as models from '../models/index.js';

const DB_OPTIONS = {
  maxPoolSize: 100,
  minPoolSize: 5,
  maxIdleTimeMS: 30000,
  serverSelectionTimeoutMS: 10000,
  socketTimeoutMS: 45000,
  retryWrites: true,
};

const connectDB = async () => {
  try {
    const conn = await mongoose.connect(process.env.MONGO_URI, DB_OPTIONS);
    logger.info(`MongoDB Connected: ${conn.connection.host}`);
    const existing = new Set(
      (await conn.connection.db.listCollections({}, { nameOnly: true }).toArray())
        .map((entry) => entry.name),
    );
    await Promise.all(
      Object.keys(models).map(async (modelName) => {
        const model = models[modelName];
        if (!model?.createCollection || existing.has(model.collection?.collectionName)) return;
        try {
          await model.createCollection();
        } catch (err) {
          // Collection may already exist; this should not fail startup.
          if (err?.codeName !== 'NamespaceExists') throw err;
        }
      })
    );
    logger.info('All database collections have been initialized.');
  } catch (error) {
    logger.error(`Error: ${error.message}`);
    process.exit(1);
  }
};

export default connectDB;
