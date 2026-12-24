import '@/styles/globals.css';
import s from './layout.module.scss';
import { geistMono, inter } from '@/config/fonts';
import { ReactQueryProvider } from '@/providers/ReactQueryProvider';
import { AuthSessionProvider } from '@/providers/AuthSessionProvider';
import { EncryptionGenerationProvider } from '@/providers/EncryptionGenerationProvider';
import { cn } from '@/utils/cn';
import { ThemeProvider } from 'next-themes';
import { Toaster } from '@/components/ui/sonner';
import { DesktopThemeSync } from '@/components/DesktopThemeSync/DesktopThemeSync';
import { ServiceWorkerRegistration } from '@/components/ServiceWorkerRegistration/ServiceWorkerRegistration';
import { PostHogIdentify } from '@/components/PostHogIdentify/PostHogIdentify';
export { metadata, viewport } from '@/config/meta';

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className={cn(inter.variable, geistMono.variable)} suppressHydrationWarning>
      <body className={cn('antialiased', s.body)}>
        <ThemeProvider attribute="class" defaultTheme="system" storageKey="sn-theme">
          <DesktopThemeSync />
          <AuthSessionProvider>
            <EncryptionGenerationProvider>
              <ReactQueryProvider>
                <PostHogIdentify />
                {children}
              </ReactQueryProvider>
            </EncryptionGenerationProvider>
          </AuthSessionProvider>
          {/* Clickable over a modal, but never part of a select-all: the draft toast names note titles. */}
          <div data-backdrop-exempt className="select-none">
            <Toaster />
          </div>
          <ServiceWorkerRegistration />
        </ThemeProvider>
      </body>
    </html>
  );
}
