import { useState } from "react";
import {
  CheckCircle2,
  ExternalLink,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import {
  clearUserApiKey,
  getUserApiKey,
  maskApiKey,
  setUserApiKey,
  verifyUserApiKey,
} from "@/services/gemini/geminiService";
import { useAIChatStore } from "@/store/aiChatStore";

interface UserApiKeyCardProps {
  compact?: boolean;
  onSaved?: () => void;
  onRemoved?: () => void;
}

export function UserApiKeyCard({
  compact = false,
  onSaved,
  onRemoved,
}: UserApiKeyCardProps) {
  const refreshKeyReady = useAIChatStore((s) => s.refreshKeyReady);
  const [savedKey, setSavedKey] = useState<string>(() => getUserApiKey());
  const [draft, setDraft] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{
    type: "ok" | "error";
    text: string;
  } | null>(null);

  const handleSaveAndVerify = async () => {
    const candidate = draft.trim() || savedKey;
    if (!candidate) {
      setStatusMsg({
        type: "error",
        text: "Please paste your Gemini API key first.",
      });
      return;
    }
    setBusy(true);
    setStatusMsg(null);
    try {
      const result = await verifyUserApiKey(candidate);
      if (!result.ok) {
        setStatusMsg({
          type: "error",
          text: result.error || "Invalid Gemini API key.",
        });
        return;
      }
      setUserApiKey(candidate);
      setSavedKey(candidate);
      setDraft("");
      setShowKey(false);
      await refreshKeyReady();
      setStatusMsg({
        type: "ok",
        text: "Verified and saved locally in this browser.",
      });
      onSaved?.();
    } finally {
      setBusy(false);
    }
  };

  const handleRemove = async () => {
    clearUserApiKey();
    setSavedKey("");
    setDraft("");
    setStatusMsg(null);
    await refreshKeyReady();
    onRemoved?.();
  };

  return (
    <div className={compact ? "space-y-3" : "space-y-4"}>
      {savedKey && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-emerald-400/25 bg-emerald-500/10 px-3.5 py-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-400" />
            <div className="min-w-0">
              <p className="text-xs font-medium text-emerald-200">
                Your key is active on this device
              </p>
              <p className="font-mono text-xs text-[var(--color-text-muted)] truncate">
                {maskApiKey(savedKey)}
              </p>
            </div>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void handleRemove()}
            disabled={busy}
            className="text-red-300 hover:text-red-200"
          >
            <Trash2 size={13} /> Remove
          </Button>
        </div>
      )}

      <div className="space-y-2">
        <label className="block text-xs font-medium text-[var(--color-text-muted)]">
          {savedKey ? "Replace Gemini API key" : "Your Gemini API key"}
        </label>
        <div className="flex gap-2">
          <div className="relative flex-1 min-w-0">
            <KeyRound
              size={14}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] pointer-events-none"
            />
            <Input
              type={showKey ? "text" : "password"}
              autoComplete="off"
              spellCheck={false}
              placeholder="Paste your key (e.g. AIza...)"
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                if (statusMsg) setStatusMsg(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !busy) {
                  void handleSaveAndVerify();
                }
              }}
              className="w-full pl-9 pr-10 font-mono text-xs"
            />
            <button
              type="button"
              onClick={() => setShowKey((v) => !v)}
              aria-label={showKey ? "Hide API key" : "Show API key"}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)] hover:text-white transition-colors"
            >
              {showKey ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
          <Button
            variant="primary"
            onClick={() => void handleSaveAndVerify()}
            disabled={busy || (!draft.trim() && !savedKey)}
            className="shrink-0"
          >
            {busy ? (
              <>
                <Loader2 size={14} className="animate-spin" /> Checking
              </>
            ) : savedKey && !draft.trim() ? (
              "Re-verify"
            ) : (
              "Save & Verify"
            )}
          </Button>
        </div>
      </div>

      {statusMsg && (
        <p
          className={`text-xs ${
            statusMsg.type === "ok" ? "text-emerald-300" : "text-red-400"
          }`}
        >
          {statusMsg.text}
        </p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--color-text-muted)]">
        <span>
          Stored only in your browser&apos;s local storage — never saved to StudyOS servers or database.
        </span>
        <a
          href="https://aistudio.google.com/apikey"
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-purple-300 hover:text-purple-200 underline underline-offset-2 shrink-0"
        >
          Get API key <ExternalLink size={12} />
        </a>
      </div>
    </div>
  );
}
