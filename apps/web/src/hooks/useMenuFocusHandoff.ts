import { useRef } from "react";

export function useMenuFocusHandoff() {
  const handedOff = useRef(false);
  return {
    onOpenChange: (open: boolean) => {
      if (open) handedOff.current = false;
    },
    finalFocus: () => !handedOff.current,
    handOff: () => {
      handedOff.current = true;
    },
  };
}
