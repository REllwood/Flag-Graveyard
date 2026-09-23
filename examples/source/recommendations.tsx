export function Recommendations({ flags, experimentKey }) {
  const layout = flags.get("recommendations-layout");
  const auxiliary = flags.get(experimentKey);
  return { layout, auxiliary };
}
