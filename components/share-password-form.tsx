"use client";

import { useState } from "react";
import { Lock, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "sonner";
import { apiErrorDetail, getApiUrl, getAuthHeaders } from "@/lib/api-client";
import { useStillThisAccount } from "@/lib/use-still-this-account";

interface SharePasswordFormProps {
  slug: string;
  deleteToken?: string;
  hasPassword?: boolean;
  onSuccess?: (hasPassword: boolean) => void;
}

export function SharePasswordForm({
  slug,
  deleteToken,
  hasPassword = false,
  onSuccess,
}: SharePasswordFormProps) {
  const stillThisAccount = useStillThisAccount();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (passwordValue: string | null) => {
    if (!stillThisAccount()) return;
    setLoading(true);
    setError(null);
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const auth = await getAuthHeaders();
      if (!stillThisAccount()) return;
      if (auth.Authorization) headers.Authorization = auth.Authorization;

      const res = await fetch(getApiUrl(`/api/shares/${slug}/set-password`), {
        method: "POST",
        headers,
        body: JSON.stringify({
          password: passwordValue,
          ...(deleteToken ? { delete_token: deleteToken } : {}),
        }),
      });
      if (!stillThisAccount()) return;
      if (!res.ok) {
        const detail = await apiErrorDetail(res, "Failed to update password.");
        if (!stillThisAccount()) return;
        setError(detail);
        return;
      }
      toast.success(passwordValue ? "Password set" : "Password removed");
      setPassword("");
      setConfirm("");
      onSuccess?.(passwordValue !== null);
    } catch {
      if (!stillThisAccount()) return;
      setError("Network error. Please try again.");
    } finally {
      setLoading(false);
    }
  };

  const handleSet = async (e: React.FormEvent) => {
    e.preventDefault();
    if (password.length < 4) {
      setError("Password must be at least 4 characters.");
      return;
    }
    if (password !== confirm) {
      setError("Passwords do not match.");
      return;
    }
    await submit(password);
  };

  const handleRemove = async () => {
    if (!window.confirm("Remove password protection from this share?")) return;
    await submit(null);
  };

  return (
    <form onSubmit={handleSet} className="mt-2 flex flex-col gap-3 rounded-lg bg-raised p-3">
      <div className="flex items-center gap-2 text-sm font-medium">
        <Lock className="size-4 shrink-0" />
        Password Protection
      </div>

      <Input
        type="password"
        placeholder="New password (min 4 chars)..."
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        disabled={loading}
        autoComplete="new-password"
        className="h-10 rounded-md"
      />
      <Input
        type="password"
        placeholder="Confirm password..."
        value={confirm}
        onChange={(e) => setConfirm(e.target.value)}
        disabled={loading}
        autoComplete="new-password"
        className="h-10 rounded-md"
      />

      {error && <p className="text-[13px] text-destructive">{error}</p>}

      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={loading || !password} className="rounded-md">
          {loading ? <Loader2 className="size-3 animate-spin" /> : null}
          Set Password
        </Button>
        {hasPassword && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={loading}
            onClick={handleRemove}
            className="text-destructive hover:text-destructive rounded-md"
          >
            Remove
          </Button>
        )}
      </div>
    </form>
  );
}
