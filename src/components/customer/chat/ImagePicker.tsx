"use client";

import { useEffect, useRef, useState } from "react";
import { ClipboardPaste, ImageIcon } from "lucide-react";
import { chromeLink, galleryAccept, isAndroid, isImageFile, isInAppBrowser, isUcBrowser, prepareImageWithStatus } from "@/lib/browser";
import { forgetPicking, rememberPicking } from "@/lib/pickingMemory";
import { recordUploadProblem } from "@/lib/supabase/uploadProblems";

const WAIT_FOR_FILE_MS = 1500;
const TRIES_BEFORE_FILES = 2;
const LOW_MEMORY = "Your phone ran low on memory. Close other apps and tabs, then choose the picture again.";
const NOTHING_TO_PASTE = "No picture found. Open the screenshot in your gallery, tap Copy, then try again.";

type ImagePickerProps = {
  image: string | null;
  onChange: (image: string | null) => void;
  label?: string;
  failedUploads?: number;
  customerId?: string;
  pageReloaded?: boolean;
};

export default function ImagePicker({ image, onChange, label = "Choose screenshot", failedUploads = 0, customerId, pageReloaded = false }: ImagePickerProps) {
  const galleryInput = useRef<HTMLInputElement>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const stopWaiting = useRef<(() => void) | null>(null);
  const [error, setError] = useState(pageReloaded ? LOW_MEMORY : "");
  const [loading, setLoading] = useState(false);
  // old browser  not make  picture smaller
  const [outdated, setOutdated] = useState(false);
  const [failures, setFailures] = useState(pageReloaded ? 1 : 0);
  const [filesFailed, setFilesFailed] = useState(false);
  const [weakBrowser] = useState(() => isInAppBrowser() || isUcBrowser());
  const [canPaste] = useState(() => typeof navigator.clipboard?.read === "function");

  useEffect(() => () => stopWaiting.current?.(), []);

  const countFailure = (reason: string, fromFiles: boolean) => {
    setFailures((count) => count + 1);
    if (fromFiles) setFilesFailed(true);
    recordUploadProblem(reason);
  };

  const waitForFile = (fromFiles: boolean) => {
    stopWaiting.current?.();
    let timer: number | undefined;

    const onReturn = () => {
      if (document.visibilityState !== "visible") return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        stopWaiting.current?.();
        countFailure("no file came back from the picker", fromFiles);
      }, WAIT_FOR_FILE_MS);
    };

    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onReturn);
    stopWaiting.current = () => {
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onReturn);
      window.clearTimeout(timer);
      stopWaiting.current = null;
      forgetPicking();
    };
    if (customerId) rememberPicking(customerId);
  };

  const openPicker = (fromFiles: boolean) => {
    const input = fromFiles ? filesInput.current : galleryInput.current;
    if (!input) return;
    if (!fromFiles) input.accept = galleryAccept();
    setError("");
    waitForFile(fromFiles);
    input.click();
  };

  const addFile = async (file: File, fromFiles: boolean) => {
    if (!isImageFile(file)) {
      setError("Please choose an image file.");
      return;
    }
    setError("");
    setLoading(true);
    try {
      const prepared = await prepareImageWithStatus(file);
      setOutdated(prepared.original);
      setFailures(0);
      onChange(prepared.image);
    } catch (problem) {
      const message = problem instanceof Error ? problem.message : "This picture couldn't be opened. Please choose it again.";
      const name = problem instanceof Error ? problem.name : "Error";
      setError(message);
      countFailure(`${name}: ${message} (${file.type || "no type"}, ${file.size} bytes)`, fromFiles);
    }
    setLoading(false);
  };

  const pickFile = async (input: HTMLInputElement, fromFiles: boolean) => {
    const file = input.files?.[0];
    if (!file) return;
    stopWaiting.current?.();
    await addFile(file, fromFiles);
    // Cleared only now: some phones stop giving access to the picture once the input is emptied.
    input.value = "";
  };

  const pasteImage = async () => {
    try {
      for (const item of await navigator.clipboard.read()) {
        const type = item.types.find((name) => name.startsWith("image/"));
        if (type) return await addFile(new File([await item.getType(type)], "pasted.png", { type }), false);
      }
      setError(NOTHING_TO_PASTE);
    } catch {
      setError(NOTHING_TO_PASTE);
    }
  };

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const file = Array.from(event.clipboardData?.files ?? []).find((item) => item.type.startsWith("image/"));
      if (file) void addFile(file, false);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  });

  const tries = failures + failedUploads;
  const useFiles = !image && tries >= TRIES_BEFORE_FILES;

  return (
    <div>
      {weakBrowser && !image && (
        <div className="mb-3 rounded-xl bg-amber-50 text-amber-900 px-3 py-2.5 text-[12.5px]">
          <p>Pictures may not work in this browser. Please open this page in {isAndroid() ? "Chrome" : "Safari"} and sign in there.</p>
          {isAndroid() && (
            <a href={chromeLink()} className="mt-1 inline-block font-semibold underline">
              Open in Chrome
            </a>
          )}
        </div>
      )}
      <input ref={galleryInput} type="file" accept="image/*" hidden onChange={(event) => pickFile(event.target, false)} />
      <input ref={filesInput} type="file" hidden onChange={(event) => pickFile(event.target, true)} />
      <button
        type="button"
        disabled={loading}
        onClick={() => openPicker(useFiles)}
        className="w-full rounded-2xl border border-dashed border-black/15 bg-[var(--bg)]/50 hover:border-[color-mix(in_srgb,var(--accent)_55%,transparent)] transition overflow-hidden"
      >
        {image ? (
          <img src={image} alt="Selected screenshot" className="w-full max-h-40 object-contain bg-black/5" />
        ) : (
          <div className="py-5 flex flex-col items-center gap-2 text-[var(--muted)]">
            <div className="size-11 rounded-full bg-black/[0.04] grid place-items-center text-[var(--text)]">
              <ImageIcon size={19} />
            </div>
            <div className="text-[14px] font-semibold text-[var(--text)]">{loading ? "Loading…" : useFiles ? "Choose from Files" : label}</div>
            <div className="text-[12px]">PNG or JPG from your {useFiles ? "files" : "gallery"}</div>
          </div>
        )}
      </button>
      {canPaste && !image && (
        <>
          <div className="my-3 flex items-center gap-3 text-[12px] text-[var(--muted)] before:h-px before:flex-1 before:bg-[var(--line)] after:h-px after:flex-1 after:bg-[var(--line)]">or</div>
          <button
            type="button"
            disabled={loading}
            onClick={pasteImage}
            className="w-full flex items-center justify-center gap-2 rounded-2xl border border-[var(--line)] bg-[var(--surface)] py-3 text-[14px] font-semibold text-[var(--text)] hover:border-[color-mix(in_srgb,var(--accent)_55%,transparent)] transition"
          >
            <ClipboardPaste size={17} />
            Paste screenshot
          </button>
          <p className="mt-2 text-[12px] text-[var(--muted)]">Gallery not working? Open the screenshot in your gallery, tap Copy, then come back and tap Paste screenshot.</p>
        </>
      )}
      {image && (
        <button type="button" onClick={() => onChange(null)} className="mt-2 text-[12.5px] text-[var(--muted)] hover:text-[var(--text)]">
          Remove screenshot
        </button>
      )}
      {error &&<p className="mt-2 text-[12.5px] text-red-600">{error}</p>}
      {!image && !error && tries > 0 && (
        <p className="mt-2 text-[12.5px] text-red-600">
          {filesFailed ? "Picture still wasn't added. Please update Chrome, then try again." : useFiles ? "Now you can try Choose from Files." : "Picture wasn't added. Please try again."}
        </p>
      )}
      {image && outdated && <p className="mt-2 text-[12.5px] text-amber-700">Your browser is out of date. Please update it for a smoother experience.</p>}
    </div>
  );
}
