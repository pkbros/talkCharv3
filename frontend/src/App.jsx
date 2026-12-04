import { useState } from "react";
import InterviewRoom from "./pages/InterviewRoom";
import ScorecardScreen from "./pages/ScorecardScreen";
import SetupScreen from "./pages/SetupScreen";

/**
 * Top-level 3-screen state machine for TalkChar v4 AI Technical Interviewer:
 * "setup" -> "interview" -> "scorecard".
 */
export default function App() {
  const [screen, setScreen] = useState("setup");
  const [sessionData, setSessionData] = useState(null);
  const [scorecardData, setScorecardData] = useState(null);
  const [transcriptLog, setTranscriptLog] = useState([]);

  const handleSessionStarted = (startedSession) => {
    setSessionData(startedSession);
    setScorecardData(null);
    setTranscriptLog([]);
    setScreen("interview");
  };

  const handleEvaluationComplete = (scorecard) => {
    setScorecardData(scorecard);
    setScreen("scorecard");
  };

  const handleStartNewInterview = () => {
    setSessionData(null);
    setScorecardData(null);
    setTranscriptLog([]);
    setScreen("setup");
  };

  if (screen === "interview" && sessionData) {
    return (
      <InterviewRoom
        key={sessionData.session_id}
        sessionData={sessionData}
        transcriptLog={transcriptLog}
        setTranscriptLog={setTranscriptLog}
        onEvaluationComplete={handleEvaluationComplete}
      />
    );
  }

  if (screen === "scorecard" && scorecardData && sessionData) {
    return (
      <ScorecardScreen
        scorecardData={scorecardData}
        sessionData={sessionData}
        transcriptLog={transcriptLog}
        onStartNewInterview={handleStartNewInterview}
      />
    );
  }

  return <SetupScreen onSessionStarted={handleSessionStarted} />;
}
