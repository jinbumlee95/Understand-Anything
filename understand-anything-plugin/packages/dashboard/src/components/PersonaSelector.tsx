import { useDashboardStore } from "../store";
import { useI18n } from "../contexts/I18nContext";
import type { Persona } from "../store";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

export default function PersonaSelector() {
  const persona = useDashboardStore((s) => s.persona);
  const setPersona = useDashboardStore((s) => s.setPersona);
  const { t } = useI18n();

  const personas: { id: Persona; label: string; description: string }[] = [
    { id: "non-technical", label: t.personaSelector.overview, description: t.personaSelector.overviewDesc },
    { id: "junior", label: t.personaSelector.learn, description: t.personaSelector.learnDesc },
    { id: "experienced", label: t.personaSelector.deepDive, description: t.personaSelector.deepDiveDesc },
  ];

  return (
    <ToggleGroup
      type="single"
      variant="segmented"
      spacing={1}
      size="sm"
      value={persona}
      onValueChange={(v) => v && setPersona(v as Persona)}
      className="h-8"
    >
      {personas.map((p) => (
        <Tooltip key={p.id}>
          <TooltipTrigger asChild>
            <ToggleGroupItem value={p.id} className="px-2.5 text-xs">
              {p.label}
            </ToggleGroupItem>
          </TooltipTrigger>
          <TooltipContent className="max-w-60">{p.description}</TooltipContent>
        </Tooltip>
      ))}
    </ToggleGroup>
  );
}
