// "While you were away": what happened at the table while you weren't looking, in a few lines,
// with a way to put it by (it goes by itself after a while when it's your move, so you can get on
// with it). For a game you came back to after the link dropped or the phone slept (Overlays.tsx).

import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { sfx } from '../../audio/sfx';

/** How long the card stays up by itself when it's your move. */
export const AWAY_CARD_MS = 8000;

export function AwaySummary({ lines, onClose, yours }: { lines: string[]; onClose: () => void; yours: boolean }) {
  const [paused, setPaused] = useState(false);
  useEffect(() => {
    if (!yours || paused) return;
    const t = setTimeout(onClose, AWAY_CARD_MS);
    return () => clearTimeout(t);
  }, [yours, lines, paused, onClose]);
  return (
    <motion.section
      key="away"
      className="away-summary parchment"
      aria-label="While you were away"
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocus={() => setPaused(true)}
      onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setPaused(false)}
      initial={{ opacity: 0, y: -8 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, transition: { duration: 0.15 } }}
    >
      <h3>While you were away</h3>
      <ul>
        {lines.map((l, i) => (
          <li key={i}>{l}</li>
        ))}
      </ul>
      <button type="button" className="btn ghost small" onClick={() => (sfx.play('click'), onClose())}>
        Got it
      </button>
    </motion.section>
  );
}
