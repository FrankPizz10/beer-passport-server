// Loaded only by the disposable test container. Keep production authentication intact.
const { admin } = require('/beer-passport-server/dist/src/Firebase/firebase.js');
admin.auth().verifyIdToken = async token => {
  if (!['rehearsal-owner', 'rehearsal-admin', 'rehearsal-stranger'].includes(token)) {
    throw Object.assign(new Error('Invalid test token'), { code: 'auth/argument-error' });
  }
  return { uid: token, user_id: token };
};
