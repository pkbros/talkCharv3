import { useState } from "react";

const DIFFICULTY_LABELS = {
  standard: "Standard",
  strict: "Strict",
  bar_raiser: "Bar Raiser",
};

const RUBRIC_AXES = [
  { key: "technical_depth", label: "Technical Depth" },
  { key: "communication", label: "Communication" },
  { key: "problem_solving", label: "Problem Solving" },
  { key: "resume_alignment", label: "Resume Alignment" },
];

const SIGNAL_CLASS_MAP = {
  "Strong Hire": "is-strong-hire",
  Hire: "is-hire",
  "Lean Hire": "is-lean-hire",
  "Lean No Hire": "is-lean-no-hire",
  "No Hire": "is-no-hire",
};

function clampScore(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function slugify(value) {
  return String(value || "candidate")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
}

function downloadBlob(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function buildMarkdownReport(sessionData, scorecardData) {
  const overall = clampScore(scorecardData?.overall_score);
  const rubric = scorecardData?.rubric || {};
  const strengths = Array.isArray(scorecardData?.strengths)
    ? scorecardData.strengths
    : [];
  const redFlags = Array.isArray(scorecardData?.red_flags)
    ? scorecardData.red_flags
    : [];
  const breakdown = Array.isArray(scorecardData?.question_breakdown)
    ? scorecardData.question_breakdown
    : [];

  const lines = [
    `# Interview Scorecard — ${sessionData?.candidate_name || "Candidate"}`,
    "",
    `- **Target Role:** ${sessionData?.role || "N/A"}`,
    `- **Strictness:** ${
      DIFFICULTY_LABELS[sessionData?.difficulty] || sessionData?.difficulty || "N/A"
    }`,
    `- **Overall Score:** ${overall} / 100`,
    `- **Hiring Signal:** ${scorecardData?.hiring_signal || "N/A"}`,
    "",
    "## Rubric Breakdown",
    "",
    "| Dimension | Score |",
    "| --- | --- |",
    ...RUBRIC_AXES.map(
      (axis) => `| ${axis.label} | ${clampScore(rubric[axis.key])} / 100 |`
    ),
    "",
    "## Strengths",
    "",
    ...(strengths.length > 0
      ? strengths.map((s) => `- ${s}`)
      : ["- None recorded."]),
    "",
    "## Red Flags & Resume Gaps",
    "",
    ...(redFlags.length > 0
      ? redFlags.map((r) => `- ${r}`)
      : ["- None recorded."]),
    "",
    "## Question-by-Question Critique",
    "",
  ];

  if (breakdown.length === 0) {
    lines.push("No individual question critiques recorded.");
  } else {
    breakdown.forEach((item, index) => {
      lines.push(
        `### ${index + 1}. ${item.question || "Question"} (${clampScore(
          item.score
        )} / 100)`
      );
      lines.push("");
      lines.push(`**Candidate Summary:** ${item.candidate_summary || "N/A"}`);
      lines.push("");
      lines.push(`**Critique:** ${item.critique || "N/A"}`);
      lines.push("");
    });
  }

  return lines.join("\n");
}

/**
 * Screen 3: Post-interview structured evaluation scorecard with rubric bars,
 * strengths/red-flags, expandable question critique accordion, and JSON/MD export.
 */
export default function ScorecardScreen({
  scorecardData,
  sessionData,
  transcriptLog,
  onStartNewInterview,
}) {
  const breakdown = Array.isArray(scorecardData?.question_breakdown)
    ? scorecardData.question_breakdown
    : [];

  const [expandedIndexes, setExpandedIndexes] = useState(() =>
    breakdown.length > 0 ? { 0: true } : {}
  );

  const overallScore = clampScore(scorecardData?.overall_score);
  const hiringSignal = scorecardData?.hiring_signal || "Lean Hire";
  const signalClass = SIGNAL_CLASS_MAP[hiringSignal] || "is-lean-hire";
  const rubric = scorecardData?.rubric || {};
  const strengths = Array.isArray(scorecardData?.strengths)
    ? scorecardData.strengths
    : [];
  const redFlags = Array.isArray(scorecardData?.red_flags)
    ? scorecardData.red_flags
    : [];

  const radius = 58;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset =
    circumference - (overallScore / 100) * circumference;

  const toggleAccordion = (idx) => {
    setExpandedIndexes((prev) => ({ ...prev, [idx]: !prev[idx] }));
  };

  const handleExportJson = () => {
    const payload = {
      session: {
        session_id: sessionData?.session_id,
        candidate_name: sessionData?.candidate_name,
        role: sessionData?.role,
        difficulty: sessionData?.difficulty,
      },
      scorecard: scorecardData,
      transcript: transcriptLog || [],
    };
    const fileSlug = slugify(sessionData?.candidate_name);
    downloadBlob(
      JSON.stringify(payload, null, 2),
      `interview-scorecard-${fileSlug}.json`,
      "application/json"
    );
  };

  const handleExportMarkdown = () => {
    const md = buildMarkdownReport(sessionData, scorecardData);
    const fileSlug = slugify(sessionData?.candidate_name);
    downloadBlob(
      md,
      `interview-scorecard-${fileSlug}.md`,
      "text/markdown;charset=utf-8"
    );
  };

  return (
    <main className="studio-shell scorecard-page">
      <div className="scorecard-container">
        <header className="scorecard-topbar">
          <div className="scorecard-title-group">
            <span className="scorecard-kicker">Post-Interview Evaluation</span>
            <h1 className="scorecard-title">
              {sessionData?.candidate_name || "Candidate"} Scorecard
            </h1>
            <div className="scorecard-subtitle">
              {sessionData?.role || "Engineering Role"} ·{" "}
              {DIFFICULTY_LABELS[sessionData?.difficulty] ||
                sessionData?.difficulty ||
                "Standard"}{" "}
              Difficulty
            </div>
          </div>

          <div className="scorecard-actions">
            <button
              type="button"
              className="scorecard-btn"
              onClick={handleExportJson}
            >
              Export JSON
            </button>
            <button
              type="button"
              className="scorecard-btn"
              onClick={handleExportMarkdown}
            >
              Export Markdown
            </button>
            <button
              type="button"
              className="scorecard-btn is-primary"
              onClick={onStartNewInterview}
            >
              Start New Interview
            </button>
          </div>
        </header>

        {/* Overall Score Ring + 4-Axis Rubric */}
        <section className="scorecard-hero-grid">
          <div className="scorecard-card scorecard-overall-card">
            <div className="score-ring-wrap">
              <svg className="score-ring-svg" viewBox="0 0 140 140">
                <circle className="score-ring-track" cx="70" cy="70" r={radius} />
                <circle
                  className="score-ring-fill"
                  cx="70"
                  cy="70"
                  r={radius}
                  strokeDasharray={circumference}
                  strokeDashoffset={strokeDashoffset}
                />
              </svg>
              <div className="score-ring-center">
                <span className="score-ring-value">{overallScore}</span>
                <span className="score-ring-total">/ 100</span>
              </div>
            </div>

            <span className={`hiring-badge ${signalClass}`}>
              {hiringSignal}
            </span>
          </div>

          <div className="scorecard-card">
            <h2 className="scorecard-section-title">Evaluation Rubric</h2>
            <div className="rubric-list">
              {RUBRIC_AXES.map((axis) => {
                const value = clampScore(rubric[axis.key]);
                return (
                  <div key={axis.key} className="rubric-row">
                    <div className="rubric-row-head">
                      <span>{axis.label}</span>
                      <span className="rubric-row-score">{value} / 100</span>
                    </div>
                    <div
                      className="rubric-bar-track"
                      role="progressbar"
                      aria-label={axis.label}
                      aria-valuenow={value}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="rubric-bar-fill"
                        style={{ width: `${value}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </section>

        {/* Strengths vs Red Flags */}
        <section className="scorecard-two-col">
          <div className="scorecard-card">
            <h2 className="scorecard-section-title">Key Strengths</h2>
            {strengths.length === 0 ? (
              <p className="signal-empty">No specific strengths recorded.</p>
            ) : (
              <ul className="signal-list">
                {strengths.map((item, idx) => (
                  <li key={idx} className="signal-item">
                    <span
                      className="signal-dot is-strength"
                      aria-hidden="true"
                    />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="scorecard-card">
            <h2 className="scorecard-section-title">
              Red Flags &amp; Resume Gaps
            </h2>
            {redFlags.length === 0 ? (
              <p className="signal-empty">No red flags or resume gaps flagged.</p>
            ) : (
              <ul className="signal-list">
                {redFlags.map((item, idx) => (
                  <li key={idx} className="signal-item">
                    <span className="signal-dot is-flag" aria-hidden="true" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        {/* Question-by-Question Critique Accordion */}
        <section className="scorecard-card">
          <h2 className="scorecard-section-title">
            Question-by-Question Breakdown
          </h2>
          {breakdown.length === 0 ? (
            <p className="signal-empty">
              No question-level breakdown was returned for this session.
            </p>
          ) : (
            <div className="accordion-list">
              {breakdown.map((item, idx) => {
                const isOpen = Boolean(expandedIndexes[idx]);
                const score = clampScore(item.score);
                return (
                  <div key={idx} className="accordion-item">
                    <button
                      type="button"
                      className="accordion-trigger"
                      aria-expanded={isOpen}
                      onClick={() => toggleAccordion(idx)}
                    >
                      <span className="accordion-question">
                        {idx + 1}. {item.question || "Interview Topic"}
                      </span>
                      <span className="accordion-meta">
                        <span className="accordion-score-pill">
                          {score} / 100
                        </span>
                        <span className="accordion-chevron" aria-hidden="true">
                          {isOpen ? "▲" : "▼"}
                        </span>
                      </span>
                    </button>

                    {isOpen && (
                      <div className="accordion-body">
                        <div>
                          <div className="accordion-sublabel">
                            Candidate Summary
                          </div>
                          <p className="accordion-text">
                            {item.candidate_summary || "No summary provided."}
                          </p>
                        </div>
                        <div>
                          <div className="accordion-sublabel">
                            Interviewer Critique
                          </div>
                          <p className="accordion-text">
                            {item.critique || "No critique provided."}
                          </p>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
