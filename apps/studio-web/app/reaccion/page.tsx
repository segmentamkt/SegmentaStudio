import type { Metadata } from "next";
import { ReactionStudio } from "../../components/reaction-studio";

export const metadata: Metadata = {
  title: "Reacción · Segmenta Studio",
  description: "Busca un video en tendencia, graba tu reacción y Studio arma la pantalla dividida con tu palabra gancho.",
};

export default function ReactionPage() {
  return <ReactionStudio />;
}
