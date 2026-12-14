'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useQueryClient } from '@tanstack/react-query';
import { Coins, KeyRound, RefreshCw, Check, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from '@/lib/utils';
import { Header } from '@/components/layout/header';
import { PageHeader, pageClass } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { browserKeys } from '@/lib/web/client';
import type { KeyInfo, KeyPlatform } from '@/lib/browser-keys';
import { useAuthStore } from '@/store/auth-store';

/** Whether this server has live exchange rates (its own Open Exchange Rates key); null when unknown */
async function loadLiveRates(): Promise<boolean | null> {
  try {
    const response = await fetch('/api/settings/exchange-rates');
    const data = (await response.json()) as { success?: boolean; hasKey?: boolean };
    return data.success ? Boolean(data.hasKey) : null;
  } catch {
    return null;
  }
}

const STORE_NAMES: Record<KeyPlatform, string> = { apple: 'App Store Connect', google: 'Google Play' };

/** The store keys held in this browser, each with a "Forget this key" control */
function StoredKeysCard() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const clearAppleAuth = useAuthStore((s) => s.clearAppleAuth);
  const clearGoogleAuth = useAuthStore((s) => s.clearGoogleAuth);
  const [keys, setKeys] = useState<Record<KeyPlatform, KeyInfo | null> | null>(null);
  const [storageError, setStorageError] = useState(false);
  const [forgetting, setForgetting] = useState<KeyPlatform | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([browserKeys().info('apple'), browserKeys().info('google')])
      .then(([apple, google]) => {
        if (!cancelled) setKeys({ apple, google });
      })
      .catch(() => {
        if (!cancelled) setStorageError(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const forget = async (platform: KeyPlatform) => {
    setForgetting(platform);
    try {
      await browserKeys().forget(platform);
    } catch {
      toast.error(`Could not delete the ${STORE_NAMES[platform]} key from this browser. It is still stored; try again.`);
      setForgetting(null);
      return;
    }
    const next = { apple: keys?.apple ?? null, google: keys?.google ?? null, [platform]: null };
    setKeys(next);
    setForgetting(null);
    if (platform === 'apple') clearAppleAuth();
    else clearGoogleAuth();
    queryClient.clear();
    toast.success(`${STORE_NAMES[platform]} key deleted from this browser`);
    if (!next.apple && !next.google) router.push('/setup');
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <KeyRound className="h-5 w-5" />
          Store keys in this browser
        </CardTitle>
        <CardDescription>
          Your keys stay in this browser, which uses them to sign short-lived access tokens. They are kept until you
          sign out or forget them here.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        {storageError ? (
          <p className="text-sm text-destructive">This browser&apos;s key storage (IndexedDB) is unavailable.</p>
        ) : !keys ? (
          <div className="flex items-center gap-2 text-muted-foreground">
            <RefreshCw className="h-4 w-4 animate-spin" />
            Loading...
          </div>
        ) : (
          (['apple', 'google'] as const).map((platform) => {
            const info = keys[platform];
            return (
              <div key={platform} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border p-3.5">
                <div className="min-w-0">
                  <p className="font-semibold">{STORE_NAMES[platform]}</p>
                  <p className="truncate font-mono text-xs text-muted-foreground">
                    {!info
                      ? 'No key stored'
                      : info.platform === 'apple'
                        ? `Key ID ${info.keyId} · Issuer ${info.issuerId}`
                        : `${info.clientEmail} · ${info.projectId}`}
                  </p>
                </div>
                {info && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => forget(platform)}
                    disabled={forgetting !== null}
                    className="text-destructive hover:text-destructive"
                  >
                    <Trash2 className="mr-1.5 h-4 w-4" aria-hidden="true" />
                    {forgetting === platform ? 'Forgetting...' : 'Forget this key'}
                  </Button>
                )}
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}

export default function SettingsPage() {
  const [liveRates, setLiveRates] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    loadLiveRates()
      .then((live) => {
        if (!cancelled) setLiveRates(live);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <div className="flex h-full flex-col">
      <Header showSearch={false} />
      <div className={cn(pageClass, 'max-w-3xl')}>
        <PageHeader title="Settings" description="Store keys and exchange rates for this browser." />

        <div className="mb-6">
          <StoredKeysCard />
        </div>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Coins className="h-5 w-5" />
              Exchange rates
            </CardTitle>
            <CardDescription>
              Exchange rates come from this server: Open Exchange Rates, fetched once a day with the operator&apos;s
              key. You don&apos;t need a key of your own. Each pricing dialog shows the date of the rates it used.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {loading ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <RefreshCw className="h-4 w-4 animate-spin" />
                Loading...
              </div>
            ) : liveRates ? (
              <div className="flex items-center gap-3 rounded-xl bg-success p-3.5">
                <Check className="h-5 w-5 text-success-foreground" aria-hidden="true" />
                <p className="font-semibold text-success-foreground">Live exchange rates, updated daily</p>
              </div>
            ) : (
              <div className="rounded-xl border border-warn-border bg-warn p-3.5">
                <p className="font-semibold text-warn-foreground">Built-in exchange rates</p>
                <p className="text-sm text-warn-foreground">
                  {liveRates === false
                    ? 'This server has no Open Exchange Rates key, so prices use the built-in snapshot of rates.'
                    : 'Could not check this server\'s exchange rates.'}
                </p>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
