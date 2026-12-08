import { getApp, getApps, initializeApp, type FirebaseApp } from "firebase/app";
import { connectAuthEmulator, getAuth, type Auth } from "firebase/auth";
import { connectFirestoreEmulator, getFirestore, type Firestore } from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, type Functions } from "firebase/functions";

// Lazy getters: nothing initializes at import time, so `next build` (which
// prerenders client components without env values) never touches the SDK.
function getFirebaseApp(): FirebaseApp {
  if (getApps().length > 0) return getApp();
  return initializeApp({
    apiKey: process.env.NEXT_PUBLIC_FIREBASE_API_KEY,
    authDomain: process.env.NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN,
    projectId: process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID,
    storageBucket: process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET,
    messagingSenderId: process.env.NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID,
    appId: process.env.NEXT_PUBLIC_FIREBASE_APP_ID,
  });
}

// NEXT_PUBLIC_USE_EMULATORS=1 points the SDKs at the local emulators. Each
// instance is connected once (the SDKs throw on a second connect).
const emulatorsEnabled = (): boolean => process.env.NEXT_PUBLIC_USE_EMULATORS === "1";
const connected = new WeakSet<object>();
function once<T extends object>(instance: T, connect: () => void): T {
  if (emulatorsEnabled() && !connected.has(instance)) {
    connected.add(instance);
    connect();
  }
  return instance;
}

// The redirect sign-in hands its result over through an iframe of the Auth emulator; browsers
// partition that iframe's storage when the emulator is on another site than the page, so the
// emulator is addressed with the page's own host name (localhost or 127.0.0.1).
const emulatorHost = (): string =>
  typeof window !== "undefined" && window.location.hostname === "localhost" ? "localhost" : "127.0.0.1";

export const getFirebaseAuth = (): Auth => {
  const auth = getAuth(getFirebaseApp());
  return once(auth, () => connectAuthEmulator(auth, `http://${emulatorHost()}:9099`, { disableWarnings: true }));
};
export const getDb = (): Firestore => {
  const db = getFirestore(getFirebaseApp());
  return once(db, () => connectFirestoreEmulator(db, "127.0.0.1", 8080));
};
/** Callables region: southamerica-east1. */
export const getFirebaseFunctions = (): Functions => {
  const fns = getFunctions(getFirebaseApp(), "southamerica-east1");
  return once(fns, () => connectFunctionsEmulator(fns, "127.0.0.1", 5001));
};
