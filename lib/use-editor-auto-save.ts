"use client";

import { useState, useEffect, useCallback, useRef } from "react";

const STORAGE_KEY = "share-html-editor-draft";
const DEBOUNCE_MS = 2000;

interface AutoSaveResult {
  savedAt: Date | null;
  hasDraft: boolean;
  clearDraft: () => void;
  restoreDraft: () => string | null;
}

interface EditorAutoSaveOptions {
  /** False writes nothing and forgets any known draft (encryption is on). */
  enabled?: boolean;
}

export function useEditorAutoSave(content: string, options: EditorAutoSaveOptions = {}): AutoSaveResult {
  const { enabled = true } = options;
  const [savedAt, setSavedAt] = useState<Date | null>(null);
  const [hasDraft, setHasDraft] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Check for existing draft on mount
  useEffect(() => {
    if (!enabled) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- encryption turned on: a draft that exists must stop appearing restorable
      setHasDraft(false);
      return;
    }
    try {
      const existing = localStorage.getItem(STORAGE_KEY);
      setHasDraft(existing !== null && existing.length > 0);
    } catch {
      // localStorage unavailable
    }
  }, [enabled]);

  // Debounced save
  useEffect(() => {
    if (!enabled) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
    }

    if (content.length === 0) {
      return;
    }

    timerRef.current = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, content);
        setSavedAt(new Date());
        setHasDraft(true);
      } catch {
        // storage full or unavailable
      }
    }, DEBOUNCE_MS);

    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, [content, enabled]);

  const clearDraft = useCallback(() => {
    try {
      localStorage.removeItem(STORAGE_KEY);
      setHasDraft(false);
      setSavedAt(null);
    } catch {
      // localStorage unavailable
    }
  }, []);

  const restoreDraft = useCallback((): string | null => {
    try {
      const draft = localStorage.getItem(STORAGE_KEY);
      return draft;
    } catch {
      return null;
    }
  }, []);

  return { savedAt, hasDraft, clearDraft, restoreDraft };
}
