// The historical Server initializes Firebase with a service account. Generate a
// throwaway key inside the test container before replacing token verification.
const { privateKey } = require('node:crypto').generateKeyPairSync('rsa', {
  modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
Object.assign(process.env, {
  FIREBASE_TYPE: 'service_account', FIREBASE_PRIVATE_KEY: privateKey,
  FIREBASE_PRIVATE_KEY_ID: 'synthetic', FIREBASE_CLIENT_EMAIL: 'ci@example.invalid',
  FIREBASE_CLIENT_ID: 'synthetic',
});
const { admin } = require('/beer-passport-server/dist/src/Firebase/firebase.js');
admin.auth().verifyIdToken = async token => {
  if (!['rehearsal-owner', 'rehearsal-admin', 'rehearsal-stranger', 'rehearsal-friend'].includes(token)) {
    throw Object.assign(new Error('Invalid test token'), { code: 'auth/argument-error' });
  }
  return { uid: token, user_id: token };
};
