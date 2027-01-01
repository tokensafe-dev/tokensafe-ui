interface RegisteredComponent {
  dependencies?: string[];
  dependents?: string[];
}

export interface RegistryImpact {
  directlyAffected: string[];
  indirectlyAffected: string[];
  /** False when nobody declared who depends on the target, so an empty list proves nothing. */
  known: boolean;
}

/** Everything that reaches `target` through the declared dependency edges, in either direction. */
export function registryImpact(registry: Map<string, RegisteredComponent>, target: string): RegistryImpact {
  const dependentsOf = (id: string) => [
    ...(registry.get(id)?.dependents ?? []),
    ...Array.from(registry.entries())
      .filter(([, component]) => component.dependencies?.includes(id))
      .map(([name]) => name),
  ];
  const seen = new Set([target]);
  const levels: string[][] = [];
  let level = [target];
  while (level.length > 0) {
    const next: string[] = [];
    for (const id of level.flatMap(dependentsOf)) {
      if (seen.has(id)) continue;
      seen.add(id);
      next.push(id);
    }
    levels.push(next);
    level = next;
  }
  const [directlyAffected = [], ...rest] = levels;
  return {
    directlyAffected,
    indirectlyAffected: rest.flat(),
    known: directlyAffected.length > 0 || registry.get(target)?.dependents !== undefined,
  };
}
