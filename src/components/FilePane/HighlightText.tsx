import React, { useMemo } from "react";
import { matchFilter } from "../../utils/path";

interface HighlightTextProps {
  text: string;
  query: string;
  className?: string;
}

export const HighlightText: React.FC<HighlightTextProps> = React.memo(
  ({ text, query, className }) => {
    const segments = useMemo(() => {
      if (!query.trim()) return null;
      return matchFilter(text, query);
    }, [text, query]);

    if (!segments) {
      return <span className={className}>{text}</span>;
    }

    return (
      <span className={className}>
        {segments.map((seg, i) =>
          seg.matched ? (
            <mark
              key={i}
              className="bg-[var(--accent-soft)] text-[var(--accent)] rounded-[2px] px-[0.5px]"
            >
              {seg.text}
            </mark>
          ) : (
            <React.Fragment key={i}>{seg.text}</React.Fragment>
          )
        )}
      </span>
    );
  }
);

HighlightText.displayName = "HighlightText";
