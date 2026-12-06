import { initializeApp } from 'firebase/app';
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from 'firebase/app-check';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager
} from 'firebase/firestore';

const firebaseConfig = {
  projectId: "compact-plexus-clcf1",
  appId: "1:804278453156:web:13753315e0f2763ff37731",
  apiKey: "AIzaSyBOPBSWQXcQVKjGQHh9QODKlTOBfzQsV78",
  authDomain: "compact-plexus-clcf1.firebaseapp.com",
  storageBucket: "compact-plexus-clcf1.firebasestorage.app",
  messagingSenderId: "804278453156",
};

const app = initializeApp(firebaseConfig);

// App Check is optional until a reCAPTCHA Enterprise site key is configured.
// When enabled, Firebase SDK requests carry an App Check token. Enforcement must
// also be enabled for Cloud Firestore in Firebase Console after rollout.
const recaptchaEnterpriseSiteKey = import.meta.env?.VITE_FIREBASE_APPCHECK_RECAPTCHA_ENTERPRISE_SITE_KEY?.trim();
if (typeof window !== 'undefined' && recaptchaEnterpriseSiteKey) {
  initializeAppCheck(app, {
    provider: new ReCaptchaEnterpriseProvider(recaptchaEnterpriseSiteKey),
    isTokenAutoRefreshEnabled: true
  });
}
const databaseId = "ai-studio-betaclubpointstr-5acfd9f5-9724-4468-8b13-1f8bc6d3f860";

function createFirestore() {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return getFirestore(app, databaseId);
  }

  try {
    return initializeFirestore(app, {
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager()
      })
    }, databaseId);
  } catch (error) {
    console.error('Persistent Firestore cache is unavailable; using memory cache instead:', error);
    return getFirestore(app, databaseId);
  }
}

export const db = createFirestore();
