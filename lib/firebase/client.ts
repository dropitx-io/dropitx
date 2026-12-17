import { getApps, getApp, initializeApp, type FirebaseApp } from "firebase/app";
import { initializeAuth, browserPopupRedirectResolver, browserLocalPersistence, type Auth } from "firebase/auth";

const firebaseConfig = {
  apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
  authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
  projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
  storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
  appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
};

const app: FirebaseApp = getApps().length === 0 ? initializeApp(firebaseConfig) : getApp();

export const auth: Auth = initializeAuth(app, {
  // The server build of "firebase/auth" binds browserPopupRedirectResolver to
  // an error stub, not a class, and initializeAuth asserts the resolver is a
  // class at init. Attach it only where the binding is the real class (the
  // browser build), which is exactly what it was bound to here before.
  popupRedirectResolver: typeof browserPopupRedirectResolver === "function" ? browserPopupRedirectResolver : undefined,
  persistence: [browserLocalPersistence],
});
export { app as firebaseApp };
