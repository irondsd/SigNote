'use client';

import dynamic from 'next/dynamic';

const SignInMethodsList = dynamic(() => import('./SignInMethodsList').then((module) => module.SignInMethodsList), {
  ssr: false,
});

export function SignInMethods() {
  return <SignInMethodsList />;
}
