import { z } from 'zod';

// Basic Registry
const ObjectTypeSchema = z.object({
  id: z.string(),
  name: z.string(),
  version: z.number().int().default(1),
  properties: z.record(z.any()), // Simplified for now
});

class OntologyRegistry {
  constructor() {
    this.objects = new Map();
  }

  registerObjectType(schema) {
    const validated = ObjectTypeSchema.parse(schema);
    this.objects.set(validated.id, validated);
    return validated;
  }

  getObjectType(id) {
    return this.objects.get(id);
  }
}

export const registry = new OntologyRegistry();
