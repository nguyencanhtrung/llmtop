import { createContext, useContext } from "react";
import type { buildColorVM } from "../vm/colors.ts";

export const StyleColorsContext = createContext<(ReturnType<typeof buildColorVM> & { providerNames: string[] }) | null>(null);
export const useStyleColors = () => useContext(StyleColorsContext)!;
