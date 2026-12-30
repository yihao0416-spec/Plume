import { useEffect, useState } from "react";

export function useWindowWidth(): number {
  const [width, setWidth] = useState<number>(() =>
    typeof window !== "undefined" && Number.isFinite(window.innerWidth)
      ? window.innerWidth
      : 1440
  );

  useEffect(() => {
    const update = () => {
      if (typeof window !== "undefined" && Number.isFinite(window.innerWidth)) {
        setWidth(window.innerWidth);
      }
    };
    update();
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  return width;
}
