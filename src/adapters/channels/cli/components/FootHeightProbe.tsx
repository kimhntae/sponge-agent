import React, { useLayoutEffect, type RefObject } from "react";
import { useBoxMetrics, type DOMElement } from "ink";

/**
 * Tells `onHeight` how many rows the box in `target` takes, each time that changes. Draws nothing.
 *
 * Why a component of its own (T-2224): `useBoxMetrics` sets its state again after every drawing of the component that
 * calls it, and also when the box only moved. Called in `ReplApp`, that drew the whole screen a second time for
 * every piece of a streaming answer, with nothing changed, and React counted the unbroken row of them as an endless
 * loop ("Maximum update depth exceeded"). Here that state stays in a component that draws nothing, and being memoized
 * it is not drawn again with its parent: Ink's layout notice is what makes it measure. So pass a stable `onHeight`.
 */
export const FootHeightProbe = React.memo(function FootHeightProbe({ target, onHeight }: {
  target: RefObject<DOMElement | null>;
  onHeight: (rows: number) => void;
}): null {
  const { height } = useBoxMetrics(target);
  useLayoutEffect(() => onHeight(height), [height, onHeight]);
  return null;
});
