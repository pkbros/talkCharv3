import { useRef, useState } from "react";
import { unlockSharedAudioContext } from "../audio/sharedAudioContext";

const API_BASE = import.meta.env.VITE_API_BASE_URL || "http://localhost:8000";

const ROLE_PRESETS = [
  "Frontend Engineer",
  "Backend Engineer",
  "ML / AI Engineer",
  "Full-Stack Engineer",
];

const DIFFICULTIES = [
  {
    id: "standard",
    label: "Standard",
    badge: "Balanced",
    description: "Collaborative technical depth with natural resume follow-ups.",
  },
  {
    id: "strict",
    label: "Strict",
    badge: "Rigorous",
    description: "Sharp probes on metrics, edge cases, and architecture tradeoffs.",
  },
  {
    id: "bar_raiser",
    label: "Bar Raiser",
    badge: "High Bar",
    description: "Skeptical principal-level scrutiny with zero hand-waving.",
  },
];

function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes < 1024 * 1024) {
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isValidPdfFile(file) {
  if (!file) return false;
  const hasPdfExt = file.name.toLowerCase().endsWith(".pdf");
  const hasPdfMime = file.type === "application/pdf";
  return (hasPdfExt || hasPdfMime) && file.size > 0;
}

async function extractErrorMessage(response) {
  const fallback = `Server returned HTTP ${response.status} ${response.statusText || ""}`.trim();
  try {
    const text = await response.text();
    if (!text) return fallback;
    try {
      const parsed = JSON.parse(text);
      if (typeof parsed?.detail === "string") return parsed.detail;
      if (Array.isArray(parsed?.detail) && parsed.detail[0]?.msg) {
        return parsed.detail[0].msg;
      }
      if (typeof parsed?.message === "string") return parsed.message;
      return text;
    } catch {
      return text;
    }
  } catch {
    return fallback;
  }
}

/**
 * Screen 1: Resume PDF upload, target role, and strictness configuration.
 */
export default function SetupScreen({ onSessionStarted }) {
  const fileInputRef = useRef(null);
  const [resumeFile, setResumeFile] = useState(null);
  const [role, setRole] = useState("");
  const [difficulty, setDifficulty] = useState("standard");
  const [isDragging, setIsDragging] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState(null);

  const handleSelectedFile = (file) => {
    if (!file) return;
    if (!isValidPdfFile(file)) {
      setErrorMessage(
        "Please upload a non-empty PDF file (.pdf). Other file formats are not supported."
      );
      return;
    }
    setErrorMessage(null);
    setResumeFile(file);
  };

  const handleDrop = (event) => {
    event.preventDefault();
    setIsDragging(false);
    if (isSubmitting) return;
    const droppedFile = event.dataTransfer?.files?.[0];
    handleSelectedFile(droppedFile);
  };

  const handleClearFile = (event) => {
    event.stopPropagation();
    setResumeFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleSubmit = async (event) => {
    event.preventDefault();
    if (isSubmitting) return;

    unlockSharedAudioContext();

    const trimmedRole = role.trim();
    if (!resumeFile) {
      setErrorMessage("Please upload a candidate resume PDF before starting.");
      return;
    }
    if (!trimmedRole) {
      setErrorMessage("Please enter or select a target role.");
      return;
    }

    setErrorMessage(null);
    setIsSubmitting(true);

    try {
      const formData = new FormData();
      formData.append("resume", resumeFile);
      formData.append("role", trimmedRole);
      formData.append("difficulty", difficulty);

      const response = await fetch(`${API_BASE}/api/interview/start`, {
        method: "POST",
        body: formData,
      });

      if (!response.ok) {
        const message = await extractErrorMessage(response);
        throw new Error(message);
      }

      const data = await response.json();
      if (!data?.session_id) {
        throw new Error("Backend response did not include a valid session_id.");
      }

      onSessionStarted({
        session_id: data.session_id,
        candidate_name: data.candidate_name || "Candidate",
        blueprint_summary: data.blueprint_summary || "",
        opening_stage: data.opening_stage || "intro",
        role: trimmedRole,
        difficulty,
      });
    } catch (err) {
      setErrorMessage(
        err instanceof Error
          ? err.message
          : "Unable to start interview session. Check backend connectivity."
      );
      setIsSubmitting(false);
    }
  };

  return (
    <main className="studio-shell setup-page">
      <div className="setup-container">
        <header className="setup-header">
          <div className="setup-brand-pill">
            <span className="setup-brand-dot" aria-hidden="true" />
            TalkChar v4 · Studio Showcase
          </div>
          <h1 className="setup-title">AI Technical Interviewer</h1>
          <p className="setup-subtitle">
            Upload a candidate resume PDF, choose the target engineering role, and launch
            a real-time voice interview with live lip-synced presence and rubric scoring.
          </p>
        </header>

        <form className="setup-card" onSubmit={handleSubmit} noValidate>
          {errorMessage && (
            <div className="studio-error-banner" role="alert">
              <div className="studio-error-banner__content">
                <strong>Error:</strong>
                <span>{errorMessage}</span>
              </div>
              <button
                type="button"
                className="studio-error-banner__dismiss"
                onClick={() => setErrorMessage(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          {/* Resume Upload */}
          <div className="setup-field">
            <label className="setup-label" htmlFor="resume-upload-input">
              <span>Candidate Resume</span>
              <span className="setup-label-hint">PDF only</span>
            </label>

            <div
              className={`setup-dropzone ${isDragging ? "is-dragging" : ""} ${
                resumeFile ? "has-file" : ""
              }`}
              role="button"
              tabIndex={0}
              aria-label="Upload candidate resume PDF"
              onClick={() => {
                if (!resumeFile && !isSubmitting) {
                  fileInputRef.current?.click();
                }
              }}
              onKeyDown={(e) => {
                if (!resumeFile && !isSubmitting && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragOver={(e) => {
                e.preventDefault();
                if (!isSubmitting) setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
            >
              <input
                id="resume-upload-input"
                ref={fileInputRef}
                type="file"
                accept=".pdf,application/pdf"
                className="setup-file-input"
                disabled={isSubmitting}
                onChange={(e) => handleSelectedFile(e.target.files?.[0])}
              />

              {!resumeFile ? (
                <div className="setup-dropzone-empty">
                  <div className="setup-upload-icon" aria-hidden="true">
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none">
                      <path
                        d="M12 16V4m0 0-4 4m4-4 4 4M4 17v1a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-1"
                        stroke="currentColor"
                        strokeWidth="2"
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    </svg>
                  </div>
                  <div className="setup-dropzone-title">
                    Drag &amp; drop resume PDF here, or click to browse
                  </div>
                  <div className="setup-dropzone-meta">
                    Parsed on the server into an interview blueprint with targeted probes
                  </div>
                </div>
              ) : (
                <div className="setup-file-pill">
                  <div className="setup-file-info">
                    <div className="setup-file-badge">PDF</div>
                    <div style={{ minWidth: 0 }}>
                      <div className="setup-file-name" title={resumeFile.name}>
                        {resumeFile.name}
                      </div>
                      <div className="setup-file-size">
                        {formatFileSize(resumeFile.size)}
                      </div>
                    </div>
                  </div>
                  <div className="setup-file-actions">
                    <button
                      type="button"
                      className="setup-ghost-btn"
                      disabled={isSubmitting}
                      onClick={(e) => {
                        e.stopPropagation();
                        fileInputRef.current?.click();
                      }}
                    >
                      Replace
                    </button>
                    <button
                      type="button"
                      className="setup-ghost-btn"
                      disabled={isSubmitting}
                      onClick={handleClearFile}
                    >
                      Clear
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Target Role */}
          <div className="setup-field">
            <label className="setup-label" htmlFor="target-role-input">
              <span>Target Role</span>
              <span className="setup-label-hint">Pick a preset or type custom</span>
            </label>
            <input
              id="target-role-input"
              type="text"
              className="setup-input"
              placeholder="e.g., Senior Backend Engineer"
              value={role}
              disabled={isSubmitting}
              onChange={(e) => setRole(e.target.value)}
            />
            <div className="setup-chip-row" aria-label="Role presets">
              {ROLE_PRESETS.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={isSubmitting}
                  className={`setup-chip ${role.trim() === preset ? "is-active" : ""}`}
                  onClick={() => setRole(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          {/* Difficulty Selector */}
          <div className="setup-field">
            <span className="setup-label">
              <span>Interview Strictness</span>
            </span>
            <div className="setup-difficulty-grid" role="radiogroup" aria-label="Interview strictness">
              {DIFFICULTIES.map((item) => {
                const selected = difficulty === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    disabled={isSubmitting}
                    className={`setup-diff-card ${selected ? "is-selected" : ""}`}
                    onClick={() => setDifficulty(item.id)}
                  >
                    <div className="setup-diff-title">
                      <span>{item.label}</span>
                      <span className="setup-diff-badge">{item.badge}</span>
                    </div>
                    <span className="setup-diff-desc">{item.description}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <button
            type="submit"
            className="setup-submit-btn"
            disabled={isSubmitting || !resumeFile || !role.trim()}
          >
            {isSubmitting ? (
              <>
                <span className="studio-spinner" aria-hidden="true" />
                <span>Analyzing Resume &amp; Building Interview Blueprint...</span>
              </>
            ) : (
              <span>Start Technical Interview</span>
            )}
          </button>
        </form>
      </div>
    </main>
  );
}
