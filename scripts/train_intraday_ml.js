#!/usr/bin/env node
/**
 * scripts/train_intraday_ml.js
 *
 * Syncs all clean 15m bars from SQLite `candles` into `intraday_training_samples`
 * (preserving live forward fills) and runs strict chronological Walk-Forward Ridge-Logit training.
 */
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const intradayMl = require('../shared/intraday_ml');

const db = new DatabaseSync(path.join(__dirname, '..', 'market_data.db'));
db.exec('PRAGMA busy_timeout = 10000;');
const syncRes = intradayMl.syncTrainingSamplesFromArchive(db);
const trainRes = intradayMl.trainWalkForwardIntradayModel(db, { saveToDisk: true });
console.log('Sync Result :', syncRes);
console.log('Train Result:', JSON.stringify({
  ok: trainRes.ok,
  status: trainRes.status,
  dataset: trainRes.dataset,
  validation: trainRes.validation,
  featureWeights: trainRes.featureWeights
}, null, 2));
db.close();
