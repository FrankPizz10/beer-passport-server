// Use the real application and role clients with a synthetic token verifier.
const { createApp } = require('/app/dist/app.js');
createApp({ verifyIdToken: async token => {
  if (!['rehearsal-owner', 'rehearsal-admin', 'rehearsal-stranger'].includes(token)) {
    throw Object.assign(new Error('Invalid test token'), { code: 'auth/argument-error' });
  }
  return { uid: token };
} }).listen(4100);
