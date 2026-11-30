import { useState } from "react";
import type { AuthChallenge } from "../types";

interface Props {
  challenge: AuthChallenge;
  disabled?: boolean;
  onAnswer: (answers: string[] | null) => Promise<void>;
}

export function AuthChallengeForm({ challenge, disabled, onAnswer }: Props) {
  const [answers, setAnswers] = useState(() => challenge.prompts.map(() => ""));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const send = async (value: string[] | null) => {
    if (busy || disabled) return;
    setBusy(true);
    try {
      await onAnswer(value);
    } catch (caught) {
      setError(String(caught));
      setBusy(false);
    }
  };
  return (
    <form className="auth-challenge-card" onSubmit={(event) => { event.preventDefault(); void send(answers); }}>
      <strong>SSH 认证 · {challenge.endpoint}</strong>
      {challenge.name && <span>{challenge.name}</span>}
      {challenge.instructions && <span style={{ whiteSpace: "pre-wrap" }}>{challenge.instructions}</span>}
      {challenge.prompts.map((prompt, index) => (
        <label key={index}>
          <span>{prompt.prompt || `验证项 ${index + 1}`}</span>
          <input autoFocus={index === 0} type={prompt.echo ? "text" : "password"} autoComplete="off"
            spellCheck={false} value={answers[index]}
            onChange={(event) => setAnswers(answers.map((answer, i) => i === index ? event.target.value : answer))} />
        </label>
      ))}
      {error && <span role="alert">{error}</span>}
      <div className="auth-challenge-actions">
        <button type="button" className="secondary-button" disabled={busy || disabled} onClick={() => void send(null)}>取消</button>
        <button type="submit" className="primary-button" disabled={busy || disabled}>继续认证</button>
      </div>
    </form>
  );
}
