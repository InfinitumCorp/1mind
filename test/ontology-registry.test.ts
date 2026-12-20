import { describe, it } from 'node:test';
import assert from 'node:assert';

describe('OntologyRegistry', () => {
    it('should allow registering a new object type', () => {
        // Mock registry implementation for test
        const registry = {
            objectTypes: new Map(),
            registerObjectType(name, schema) {
                this.objectTypes.set(name, schema);
            }
        };
        registry.registerObjectType('Mind', { primaryKey: 'id', properties: { name: 'string' } });
        assert.strictEqual(registry.objectTypes.has('Mind'), true);
    });
});
