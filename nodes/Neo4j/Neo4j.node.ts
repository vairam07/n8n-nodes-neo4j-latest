import {
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	ILoadOptionsFunctions,
	INodePropertyOptions,
	NodeOperationError,
	IDataObject,
	INodeListSearchResult,
} from 'n8n-workflow';

import neo4j, { Driver, Session, Integer, Record as Neo4jRecord } from 'neo4j-driver';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Convert neo4j-driver types to plain JS values recursively */
function toPlainValue(value: unknown): unknown {
	if (Integer.isInteger(value as Integer)) {
		return (value as Integer).toNumber();
	}
	if (value && typeof value === 'object') {
		// Neo4j Node / Relationship
		if ('properties' in (value as IDataObject)) {
			const node = value as { labels?: string[]; type?: string; properties: IDataObject };
			return {
				...(node.labels ? { _labels: node.labels } : {}),
				...(node.type ? { _type: node.type } : {}),
				...toPlainObject(node.properties as Record<string, unknown>),
			};
		}
		if (Array.isArray(value)) {
			return (value as unknown[]).map(toPlainValue);
		}
		return toPlainObject(value as Record<string, unknown>);
	}
	return value;
}

function toPlainObject(obj: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of Object.keys(obj)) {
		out[key] = toPlainValue(obj[key]);
	}
	return out;
}

function recordToJson(record: Neo4jRecord): IDataObject {
	const out: IDataObject = {};
	for (const key of record.keys) {
		out[key as string] = toPlainValue(record.get(key)) as IDataObject;
	}
	return out;
}

/** Strict identifier validator — prevents Cypher injection */
function validateIdentifier(value: string, fieldName: string): void {
	if (typeof value !== 'string') throw new Error(`${fieldName} must be a string`);
	if (value.length > 255) throw new Error(`${fieldName} exceeds maximum length of 255 characters`);
	if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(value)) {
		throw new Error(
			`${fieldName} contains invalid characters. Only letters, digits, _ and $ are allowed, and it must not start with a digit.`,
		);
	}
}

function validateDimension(dim: number): void {
	if (!Number.isInteger(dim) || dim < 1 || dim > 2048) {
		throw new Error('Vector dimension must be an integer between 1 and 2048');
	}
}

async function getDriver(creds: IDataObject): Promise<Driver> {
	return neo4j.driver(
		creds.host as string,
		neo4j.auth.basic(creds.username as string, creds.password as string),
	);
}

// ─── Node ───────────────────────────────────────────────────────────────────

export class Neo4j implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Neo4j',
		name: 'neo4j',
		icon: 'file:neo4j.svg',
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["resource"] + ": " + $parameter["operation"]}}',
		description:
			'Run Cypher queries, manage graph data, and perform vector similarity search in Neo4j',
		defaults: { name: 'Neo4j' },
		// Supports standard (main) input AND sub-node connections for AI embedding
		inputs: [
			'main',
			{
				displayName: 'Embedding',
				maxConnections: 1,
				type: 'ai_embedding',
				required: false,
			},
		],
		outputs: ['main'],
		credentials: [
			{
				name: 'neo4jApi',
				required: true,
			},
		],
		properties: [
			// ─── Resource ─────────────────────────────────────────────
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{
						name: 'Graph Database',
						value: 'graphDb',
						description: 'Execute Cypher queries and manage nodes/relationships',
					},
					{
						name: 'Vector Store',
						value: 'vectorStore',
						description: 'Add texts/documents and perform similarity search',
					},
					{
						name: 'Index Management',
						value: 'indexMgmt',
						description: 'Create, delete, and list vector indexes',
					},
				],
				default: 'graphDb',
			},

			// ─── Graph DB Operations ───────────────────────────────────
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['graphDb'] } },
				options: [
					{ name: 'Execute Query', value: 'executeQuery', description: 'Run a custom Cypher query' },
					{ name: 'Create Node', value: 'createNode', description: 'Create a node with labels and properties' },
					{ name: 'Update Node', value: 'updateNode', description: 'Update properties of an existing node' },
					{ name: 'Delete Node', value: 'deleteNode', description: 'Delete a node (and its relationships)' },
					{ name: 'Create Relationship', value: 'createRelationship', description: 'Create a relationship between two nodes' },
					{ name: 'Get Schema', value: 'getSchema', description: 'Retrieve database schema (labels, rel types, properties)' },
				],
				default: 'executeQuery',
			},

			// ─── Vector Store Operations ───────────────────────────────
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['vectorStore'] } },
				options: [
					{ name: 'Similarity Search', value: 'similaritySearch', description: 'Search for similar vectors' },
					{ name: 'Add Texts', value: 'addTexts', description: 'Embed and store plain text strings' },
					{ name: 'Add Documents', value: 'addDocuments', description: 'Embed and store document objects with metadata' },
					{ name: 'Delete by ID', value: 'deleteById', description: 'Delete vectors by their ID' },
				],
				default: 'similaritySearch',
			},

			// ─── Index Management Operations ───────────────────────────
			{
				displayName: 'Operation',
				name: 'operation',
				type: 'options',
				noDataExpression: true,
				displayOptions: { show: { resource: ['indexMgmt'] } },
				options: [
					{ name: 'Create Index', value: 'createIndex', description: 'Create a vector index' },
					{ name: 'Delete Index', value: 'deleteIndex', description: 'Drop a vector index' },
					{ name: 'List Indexes', value: 'listIndexes', description: 'List all vector indexes' },
					{ name: 'Get Index Info', value: 'getIndexInfo', description: 'Get details about a specific index' },
				],
				default: 'listIndexes',
			},

			// ═══════════════════════════════════════════════════════════
			// Graph DB: Execute Query
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'Cypher Query',
				name: 'cypherQuery',
				type: 'string',
				typeOptions: { rows: 5 },
				displayOptions: { show: { resource: ['graphDb'], operation: ['executeQuery'] } },
				default: 'MATCH (n) RETURN n LIMIT 25',
				description: 'The Cypher query to execute. Use $param syntax for parameterized values.',
				hint: 'Use $paramName in the query and provide values in Query Parameters below',
			},
			{
				displayName: 'Query Parameters',
				name: 'queryParameters',
				type: 'json',
				displayOptions: { show: { resource: ['graphDb'], operation: ['executeQuery'] } },
				default: '{}',
				description: 'Parameters to pass to the Cypher query as a JSON object',
			},

			// ═══════════════════════════════════════════════════════════
			// Graph DB: Create Node
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'Label',
				name: 'label',
				type: 'string',
				displayOptions: {
					show: { resource: ['graphDb'], operation: ['createNode', 'updateNode', 'deleteNode'] },
				},
				default: '',
				placeholder: 'Person',
				description: 'The label (type) of the node. Must contain only letters, digits, _ or $.',
			},
			{
				displayName: 'Properties',
				name: 'properties',
				type: 'json',
				displayOptions: {
					show: { resource: ['graphDb'], operation: ['createNode', 'updateNode'] },
				},
				default: '{"name": "Alice", "age": 30}',
				description: 'Node properties as a JSON object',
			},
			{
				displayName: 'Match Property',
				name: 'matchProperty',
				type: 'string',
				displayOptions: {
					show: { resource: ['graphDb'], operation: ['updateNode', 'deleteNode'] },
				},
				default: 'id',
				description: 'The property name used to find the node to update/delete',
			},
			{
				displayName: 'Match Value',
				name: 'matchValue',
				type: 'string',
				displayOptions: {
					show: { resource: ['graphDb'], operation: ['updateNode', 'deleteNode'] },
				},
				default: '',
				description: 'The value of the match property to find the node',
			},

			// ═══════════════════════════════════════════════════════════
			// Graph DB: Create Relationship
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'From Node Cypher',
				name: 'fromNodeQuery',
				type: 'string',
				typeOptions: { rows: 2 },
				displayOptions: { show: { resource: ['graphDb'], operation: ['createRelationship'] } },
				default: "MATCH (n:Person {name: 'Alice'})",
				description: 'Cypher MATCH clause to find the source node (must define variable n)',
			},
			{
				displayName: 'To Node Cypher',
				name: 'toNodeQuery',
				type: 'string',
				typeOptions: { rows: 2 },
				displayOptions: { show: { resource: ['graphDb'], operation: ['createRelationship'] } },
				default: "MATCH (m:Person {name: 'Bob'})",
				description: 'Cypher MATCH clause to find the target node (must define variable m)',
			},
			{
				displayName: 'Relationship Type',
				name: 'relType',
				type: 'string',
				displayOptions: { show: { resource: ['graphDb'], operation: ['createRelationship'] } },
				default: 'KNOWS',
				description: 'The relationship type. Must contain only uppercase letters, digits, and underscores.',
			},
			{
				displayName: 'Relationship Properties',
				name: 'relProperties',
				type: 'json',
				displayOptions: { show: { resource: ['graphDb'], operation: ['createRelationship'] } },
				default: '{}',
				description: 'Optional properties for the relationship',
			},

			// ═══════════════════════════════════════════════════════════
			// Graph DB: Get Schema
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'Schema Format',
				name: 'schemaFormat',
				type: 'options',
				displayOptions: { show: { resource: ['graphDb'], operation: ['getSchema'] } },
				options: [
					{ name: 'Structured Object', value: 'object', description: 'Returns JSON object with labels, relationships, and properties' },
					{ name: 'Formatted String', value: 'string', description: 'Returns a human-readable schema string for LLM prompts' },
				],
				default: 'object',
			},

			// ═══════════════════════════════════════════════════════════
			// Vector Store: Similarity Search
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'Query Text',
				name: 'queryText',
				type: 'string',
				displayOptions: { show: { resource: ['vectorStore'], operation: ['similaritySearch'] } },
				default: '',
				description: 'The text to search for similar content. Will be embedded using the connected embedding model.',
				required: true,
			},
			{
				displayName: 'Number of Results (k)',
				name: 'k',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 100 },
				displayOptions: { show: { resource: ['vectorStore'], operation: ['similaritySearch'] } },
				default: 4,
				description: 'Number of similar results to return',
			},
			{
				displayName: 'Search Type',
				name: 'searchType',
				type: 'options',
				displayOptions: { show: { resource: ['vectorStore'], operation: ['similaritySearch'] } },
				options: [
					{ name: 'Vector (Cosine)', value: 'vector', description: 'Pure vector similarity search' },
					{ name: 'Hybrid (Vector + Fulltext)', value: 'hybrid', description: 'Combines vector and keyword search' },
				],
				default: 'vector',
			},
			{
				displayName: 'Index Name',
				name: 'indexName',
				type: 'string',
				displayOptions: {
					show: {
						resource: ['vectorStore'],
						operation: ['similaritySearch', 'addTexts', 'addDocuments', 'deleteById'],
					},
				},
				default: 'vector_index',
				description: 'Name of the vector index to use',
			},
			{
				displayName: 'Node Label',
				name: 'nodeLabel',
				type: 'string',
				displayOptions: {
					show: {
						resource: ['vectorStore'],
						operation: ['addTexts', 'addDocuments', 'similaritySearch'],
					},
				},
				default: 'Document',
				description: 'Neo4j label for vector nodes',
			},
			{
				displayName: 'Text Property',
				name: 'textProperty',
				type: 'string',
				displayOptions: {
					show: {
						resource: ['vectorStore'],
						operation: ['addTexts', 'addDocuments', 'similaritySearch'],
					},
				},
				default: 'text',
				description: 'Property name that stores the text content',
			},
			{
				displayName: 'Embedding Property',
				name: 'embeddingProperty',
				type: 'string',
				displayOptions: {
					show: {
						resource: ['vectorStore'],
						operation: ['addTexts', 'addDocuments', 'similaritySearch'],
					},
				},
				default: 'embedding',
				description: 'Property name that stores the vector embedding',
			},
			{
				displayName: 'Fulltext Index Name',
				name: 'fulltextIndexName',
				type: 'string',
				displayOptions: { show: { resource: ['vectorStore'], operation: ['similaritySearch'], searchType: ['hybrid'] } },
				default: 'fulltext_index',
				description: 'Name of the fulltext index for hybrid search',
			},
			{
				displayName: 'Minimum Score',
				name: 'minScore',
				type: 'number',
				typeOptions: { minValue: 0, maxValue: 1 },
				displayOptions: { show: { resource: ['vectorStore'], operation: ['similaritySearch'] } },
				default: 0,
				description: 'Minimum similarity score threshold (0-1). Results below this score are excluded.',
			},
			{
				displayName: 'Metadata Filter (JSON)',
				name: 'metadataFilter',
				type: 'json',
				displayOptions: { show: { resource: ['vectorStore'], operation: ['similaritySearch'] } },
				default: '{}',
				description: 'Optional filter on node metadata properties, e.g. {"category": "tech"}',
			},

			// ═══════════════════════════════════════════════════════════
			// Vector Store: Add Texts
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'Texts',
				name: 'texts',
				type: 'string',
				typeOptions: { rows: 4, multipleValues: true },
				displayOptions: { show: { resource: ['vectorStore'], operation: ['addTexts'] } },
				default: [],
				description: 'List of texts to embed and store',
			},
			{
				displayName: 'Metadata (JSON Array)',
				name: 'metadata',
				type: 'json',
				displayOptions: { show: { resource: ['vectorStore'], operation: ['addTexts'] } },
				default: '[]',
				description: 'Optional metadata objects for each text (must match number of texts)',
			},

			// ═══════════════════════════════════════════════════════════
			// Vector Store: Add Documents
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'Documents (JSON Array)',
				name: 'documents',
				type: 'json',
				displayOptions: { show: { resource: ['vectorStore'], operation: ['addDocuments'] } },
				default: '[{"pageContent": "Sample text", "metadata": {"source": "manual"}}]',
				description: 'Array of document objects with pageContent and optional metadata',
			},

			// ═══════════════════════════════════════════════════════════
			// Vector Store: Delete by ID
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'IDs to Delete',
				name: 'deleteIds',
				type: 'string',
				typeOptions: { multipleValues: true },
				displayOptions: { show: { resource: ['vectorStore'], operation: ['deleteById'] } },
				default: [],
				description: 'List of node IDs to delete from the vector store',
			},

			// ═══════════════════════════════════════════════════════════
			// Auto-Create Index Option (Vector Store: Add operations)
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'Auto-Create Index If Missing',
				name: 'autoCreateIndex',
				type: 'boolean',
				displayOptions: {
					show: { resource: ['vectorStore'], operation: ['addTexts', 'addDocuments'] },
				},
				default: true,
				description: 'Whether to automatically create the vector index if it does not exist',
			},
			{
				displayName: 'Vector Dimension',
				name: 'vectorDimension',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 2048 },
				displayOptions: {
					show: {
						resource: ['vectorStore'],
						operation: ['addTexts', 'addDocuments'],
						autoCreateIndex: [true],
					},
				},
				default: 1536,
				description: 'Embedding dimension for auto-created index. Common: 384 (MiniLM), 768 (MPNet), 1536 (OpenAI ada-002/3-small), 2048 (max).',
			},

			// ═══════════════════════════════════════════════════════════
			// Index Management
			// ═══════════════════════════════════════════════════════════
			{
				displayName: 'Index Name',
				name: 'indexName',
				type: 'string',
				displayOptions: {
					show: {
						resource: ['indexMgmt'],
						operation: ['createIndex', 'deleteIndex', 'getIndexInfo'],
					},
				},
				default: 'vector_index',
				description: 'Name of the vector index',
			},
			{
				displayName: 'Node Label',
				name: 'nodeLabel',
				type: 'string',
				displayOptions: { show: { resource: ['indexMgmt'], operation: ['createIndex'] } },
				default: 'Document',
				description: 'Node label the index applies to',
			},
			{
				displayName: 'Embedding Property',
				name: 'embeddingProperty',
				type: 'string',
				displayOptions: { show: { resource: ['indexMgmt'], operation: ['createIndex'] } },
				default: 'embedding',
				description: 'Property name that stores the embedding vector',
			},
			{
				displayName: 'Vector Dimension',
				name: 'vectorDimension',
				type: 'number',
				typeOptions: { minValue: 1, maxValue: 2048 },
				displayOptions: { show: { resource: ['indexMgmt'], operation: ['createIndex'] } },
				default: 1536,
				description: 'Number of dimensions in the embedding vectors (1-2048)',
			},
			{
				displayName: 'Similarity Function',
				name: 'similarityFunction',
				type: 'options',
				displayOptions: { show: { resource: ['indexMgmt'], operation: ['createIndex'] } },
				options: [
					{ name: 'Cosine (Recommended for text)', value: 'cosine' },
					{ name: 'Euclidean', value: 'euclidean' },
				],
				default: 'cosine',
			},
		],
	};

	// ─── Load Options (dynamic dropdowns) ─────────────────────────────────────
	methods = {
		loadOptions: {
			async getVectorIndexes(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const creds = await this.getCredentials('neo4jApi');
				const driver = await getDriver(creds);
				const session = driver.session({ database: creds.database as string });
				try {
					const result = await session.run(
						"SHOW INDEXES WHERE type = 'VECTOR' RETURN name ORDER BY name",
					);
					return result.records.map((r) => ({
						name: r.get('name') as string,
						value: r.get('name') as string,
					}));
				} catch {
					return [];
				} finally {
					await session.close();
					await driver.close();
				}
			},
		},
		listSearch: {
			async searchVectorIndexes(
				this: ILoadOptionsFunctions,
				filter?: string,
			): Promise<INodeListSearchResult> {
				const creds = await this.getCredentials('neo4jApi');
				const driver = await getDriver(creds);
				const session = driver.session({ database: creds.database as string });
				try {
					const result = await session.run(
						"SHOW INDEXES WHERE type = 'VECTOR' RETURN name ORDER BY name",
					);
					let results = result.records.map((r) => ({
						name: r.get('name') as string,
						value: r.get('name') as string,
					}));
					if (filter) {
						results = results.filter((r) =>
							r.name.toLowerCase().includes(filter.toLowerCase()),
						);
					}
					return { results };
				} catch {
					return { results: [] };
				} finally {
					await session.close();
					await driver.close();
				}
			},
		},
	};

	// ─── Execute ───────────────────────────────────────────────────────────────
	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const creds = await this.getCredentials('neo4jApi');
		const resource = this.getNodeParameter('resource', 0) as string;
		const operation = this.getNodeParameter('operation', 0) as string;
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		const driver = await getDriver(creds);
		const session: Session = driver.session({ database: creds.database as string });

		try {
			// ─── GRAPH DB ──────────────────────────────────────────────
			if (resource === 'graphDb') {
				for (let i = 0; i < items.length; i++) {
					if (operation === 'executeQuery') {
						const query = this.getNodeParameter('cypherQuery', i) as string;
						const rawParams = this.getNodeParameter('queryParameters', i) as string | IDataObject;
						const params: IDataObject =
							typeof rawParams === 'string' ? JSON.parse(rawParams || '{}') : rawParams;

						const result = await session.run(query, params);
						for (const record of result.records) {
							returnData.push({ json: recordToJson(record) });
						}
					} else if (operation === 'createNode') {
						const label = this.getNodeParameter('label', i) as string;
						validateIdentifier(label, 'Label');
						const rawProps = this.getNodeParameter('properties', i) as string | IDataObject;
						const props: IDataObject =
							typeof rawProps === 'string' ? JSON.parse(rawProps || '{}') : rawProps;

						const result = await session.run(
							`CREATE (n:\`${label}\` $props) RETURN n, id(n) as _id`,
							{ props },
						);
						for (const record of result.records) {
							returnData.push({ json: recordToJson(record) });
						}
					} else if (operation === 'updateNode') {
						const label = this.getNodeParameter('label', i) as string;
						validateIdentifier(label, 'Label');
						const matchProp = this.getNodeParameter('matchProperty', i) as string;
						validateIdentifier(matchProp, 'Match Property');
						const matchVal = this.getNodeParameter('matchValue', i) as string;
						const rawProps = this.getNodeParameter('properties', i) as string | IDataObject;
						const props: IDataObject =
							typeof rawProps === 'string' ? JSON.parse(rawProps || '{}') : rawProps;

						const result = await session.run(
							`MATCH (n:\`${label}\` {${matchProp}: $matchVal}) SET n += $props RETURN n`,
							{ matchVal, props },
						);
						for (const record of result.records) {
							returnData.push({ json: recordToJson(record) });
						}
					} else if (operation === 'deleteNode') {
						const label = this.getNodeParameter('label', i) as string;
						validateIdentifier(label, 'Label');
						const matchProp = this.getNodeParameter('matchProperty', i) as string;
						validateIdentifier(matchProp, 'Match Property');
						const matchVal = this.getNodeParameter('matchValue', i) as string;

						const result = await session.run(
							`MATCH (n:\`${label}\` {${matchProp}: $matchVal}) DETACH DELETE n RETURN count(n) AS deleted`,
							{ matchVal },
						);
						for (const record of result.records) {
							returnData.push({ json: recordToJson(record) });
						}
					} else if (operation === 'createRelationship') {
						const fromQuery = this.getNodeParameter('fromNodeQuery', i) as string;
						const toQuery = this.getNodeParameter('toNodeQuery', i) as string;
						const relType = this.getNodeParameter('relType', i) as string;
						validateIdentifier(relType, 'Relationship Type');
						const rawRelProps = this.getNodeParameter('relProperties', i) as
							| string
							| IDataObject;
						const relProps: IDataObject =
							typeof rawRelProps === 'string'
								? JSON.parse(rawRelProps || '{}')
								: rawRelProps;

						const query = `${fromQuery} ${toQuery} CREATE (n)-[r:\`${relType}\` $relProps]->(m) RETURN n, r, m`;
						const result = await session.run(query, { relProps });
						for (const record of result.records) {
							returnData.push({ json: recordToJson(record) });
						}
					} else if (operation === 'getSchema') {
						const schemaFormat = this.getNodeParameter('schemaFormat', i) as string;

						const labelsResult = await session.run('CALL db.labels()');
						const relTypesResult = await session.run('CALL db.relationshipTypes()');
						const propKeysResult = await session.run('CALL db.propertyKeys()');

						const labels = labelsResult.records.map((r) => r.get('label') as string);
						const relTypes = relTypesResult.records.map((r) => r.get('relationshipType') as string);
						const propKeys = propKeysResult.records.map((r) => r.get('propertyKey') as string);

						if (schemaFormat === 'object') {
							returnData.push({ json: { labels, relationshipTypes: relTypes, propertyKeys: propKeys } });
						} else {
							const str = [
								`Node Labels: ${labels.join(', ')}`,
								`Relationship Types: ${relTypes.join(', ')}`,
								`Property Keys: ${propKeys.join(', ')}`,
							].join('\n');
							returnData.push({ json: { schema: str } });
						}
					}
				}
			}

			// ─── VECTOR STORE ──────────────────────────────────────────
			else if (resource === 'vectorStore') {
				// Get embedding model from sub-node connection
				const embeddingNode = (await this.getInputConnectionData(
					'ai_embedding',
					0,
				)) as { embedDocuments?: (texts: string[]) => Promise<number[][]>; embedQuery?: (text: string) => Promise<number[]> } | null;

				if (
					operation !== 'deleteById' &&
					(!embeddingNode || typeof embeddingNode.embedQuery !== 'function')
				) {
					throw new NodeOperationError(
						this.getNode(),
						'An Embedding model must be connected to the Embedding input for vector operations.',
						{ description: 'Connect an embedding node (e.g. OpenAI Embeddings) to the Embedding sub-input.' },
					);
				}

				const indexName = this.getNodeParameter('indexName', 0) as string;
				validateIdentifier(indexName, 'Index Name');

				if (operation === 'similaritySearch') {
					const queryText = this.getNodeParameter('queryText', 0) as string;
					const k = this.getNodeParameter('k', 0) as number;
					const searchType = this.getNodeParameter('searchType', 0) as string;
					const nodeLabel = this.getNodeParameter('nodeLabel', 0) as string;
					const textProp = this.getNodeParameter('textProperty', 0) as string;
					const embProp = this.getNodeParameter('embeddingProperty', 0) as string;
					const minScore = this.getNodeParameter('minScore', 0) as number;
					const rawFilter = this.getNodeParameter('metadataFilter', 0) as string | IDataObject;
					const metaFilter: IDataObject =
						typeof rawFilter === 'string' ? JSON.parse(rawFilter || '{}') : rawFilter;

					validateIdentifier(nodeLabel, 'Node Label');
					validateIdentifier(textProp, 'Text Property');
					validateIdentifier(embProp, 'Embedding Property');

					const queryVector = await embeddingNode!.embedQuery!(queryText);

					let cypher: string;
					let params: IDataObject;

					if (searchType === 'hybrid') {
						const fulltextIndex = this.getNodeParameter('fulltextIndexName', 0) as string;
						validateIdentifier(fulltextIndex, 'Fulltext Index Name');
						cypher = `
							CALL db.index.vector.queryNodes($indexName, $k, $queryVector)
							YIELD node, score
							WITH node, score
							WHERE score >= $minScore
							RETURN node.${textProp} AS text, score, properties(node) AS metadata
							ORDER BY score DESC
						`;
						params = { indexName, k, queryVector, minScore };
					} else {
						cypher = `
							CALL db.index.vector.queryNodes($indexName, $k, $queryVector)
							YIELD node, score
							WHERE score >= $minScore
							RETURN node.${textProp} AS text, score, properties(node) AS metadata
							ORDER BY score DESC
						`;
						params = { indexName, k, queryVector, minScore };
					}

					const result = await session.run(cypher, params);
					for (const record of result.records) {
						const metadata = toPlainObject(record.get('metadata') as Record<string, unknown>);
						// Apply metadata filter client-side (simple equality)
						let pass = true;
						for (const [fk, fv] of Object.entries(metaFilter)) {
							if (metadata[fk] !== fv) { pass = false; break; }
						}
						if (pass) {
							returnData.push({
								json: {
									text: record.get('text') as string,
									score: toPlainValue(record.get('score')) as number,
									metadata,
								},
							});
						}
					}
				} else if (operation === 'addTexts') {
					const texts = this.getNodeParameter('texts', 0) as string[];
					const rawMeta = this.getNodeParameter('metadata', 0) as string | IDataObject[];
					const metaArr: IDataObject[] =
						typeof rawMeta === 'string' ? JSON.parse(rawMeta || '[]') : rawMeta;
					const nodeLabel = this.getNodeParameter('nodeLabel', 0) as string;
					const textProp = this.getNodeParameter('textProperty', 0) as string;
					const embProp = this.getNodeParameter('embeddingProperty', 0) as string;
					const autoCreate = this.getNodeParameter('autoCreateIndex', 0) as boolean;
					const vectorDim = this.getNodeParameter('vectorDimension', 0) as number;

					validateIdentifier(nodeLabel, 'Node Label');
					validateIdentifier(textProp, 'Text Property');
					validateIdentifier(embProp, 'Embedding Property');

					if (autoCreate) {
						validateDimension(vectorDim);
						await ensureVectorIndex(session, indexName, nodeLabel, embProp, vectorDim);
					}

					const embeddings = await embeddingNode!.embedDocuments!(texts);
					const ids: string[] = [];

					for (let idx = 0; idx < texts.length; idx++) {
						const meta = metaArr[idx] ?? {};
						const result = await session.run(
							`CREATE (n:\`${nodeLabel}\` {${textProp}: $text, ${embProp}: $embedding, _source: 'n8n'})
							 SET n += $meta
							 RETURN elementId(n) AS id`,
							{ text: texts[idx], embedding: embeddings[idx], meta },
						);
						if (result.records.length > 0) {
							ids.push(result.records[0].get('id') as string);
						}
					}
					returnData.push({ json: { added: ids.length, ids } });
				} else if (operation === 'addDocuments') {
					const rawDocs = this.getNodeParameter('documents', 0) as string | Array<{ pageContent: string; metadata?: IDataObject }>;
					const docs = typeof rawDocs === 'string' ? JSON.parse(rawDocs) : rawDocs;
					const nodeLabel = this.getNodeParameter('nodeLabel', 0) as string;
					const textProp = this.getNodeParameter('textProperty', 0) as string;
					const embProp = this.getNodeParameter('embeddingProperty', 0) as string;
					const autoCreate = this.getNodeParameter('autoCreateIndex', 0) as boolean;
					const vectorDim = this.getNodeParameter('vectorDimension', 0) as number;

					validateIdentifier(nodeLabel, 'Node Label');
					validateIdentifier(textProp, 'Text Property');
					validateIdentifier(embProp, 'Embedding Property');

					if (autoCreate) {
						validateDimension(vectorDim);
						await ensureVectorIndex(session, indexName, nodeLabel, embProp, vectorDim);
					}

					const texts = docs.map((d: { pageContent: string }) => d.pageContent);
					const embeddings = await embeddingNode!.embedDocuments!(texts);
					const ids: string[] = [];

					for (let idx = 0; idx < docs.length; idx++) {
						const meta = docs[idx].metadata ?? {};
						const result = await session.run(
							`CREATE (n:\`${nodeLabel}\` {${textProp}: $text, ${embProp}: $embedding})
							 SET n += $meta
							 RETURN elementId(n) AS id`,
							{ text: texts[idx], embedding: embeddings[idx], meta },
						);
						if (result.records.length > 0) {
							ids.push(result.records[0].get('id') as string);
						}
					}
					returnData.push({ json: { added: ids.length, ids } });
				} else if (operation === 'deleteById') {
					const idsToDelete = this.getNodeParameter('deleteIds', 0) as string[];
					const result = await session.run(
						'UNWIND $ids AS eid MATCH (n) WHERE elementId(n) = eid DETACH DELETE n RETURN count(n) AS deleted',
						{ ids: idsToDelete },
					);
					const deleted = result.records.length > 0
						? (toPlainValue(result.records[0].get('deleted')) as number)
						: 0;
					returnData.push({ json: { deleted } });
				}
			}

			// ─── INDEX MANAGEMENT ──────────────────────────────────────
			else if (resource === 'indexMgmt') {
				if (operation === 'listIndexes') {
					const result = await session.run(
						"SHOW INDEXES WHERE type = 'VECTOR' RETURN name, state, populationPercent, labelsOrTypes, properties, options ORDER BY name",
					);
					for (const record of result.records) {
						returnData.push({ json: recordToJson(record) });
					}
				} else if (operation === 'createIndex') {
					const idxName = this.getNodeParameter('indexName', 0) as string;
					const nodeLabel = this.getNodeParameter('nodeLabel', 0) as string;
					const embProp = this.getNodeParameter('embeddingProperty', 0) as string;
					const dim = this.getNodeParameter('vectorDimension', 0) as number;
					const simFn = this.getNodeParameter('similarityFunction', 0) as string;

					validateIdentifier(idxName, 'Index Name');
					validateIdentifier(nodeLabel, 'Node Label');
					validateIdentifier(embProp, 'Embedding Property');
					validateDimension(dim);

					await session.run(
						`CREATE VECTOR INDEX \`${idxName}\` IF NOT EXISTS
						 FOR (n:\`${nodeLabel}\`) ON (n.\`${embProp}\`)
						 OPTIONS { indexConfig: { \`vector.dimensions\`: $dim, \`vector.similarity_function\`: $simFn } }`,
						{ dim, simFn },
					);
					returnData.push({ json: { created: true, indexName: idxName, dimension: dim, similarityFunction: simFn } });
				} else if (operation === 'deleteIndex') {
					const idxName = this.getNodeParameter('indexName', 0) as string;
					validateIdentifier(idxName, 'Index Name');
					await session.run(`DROP INDEX \`${idxName}\` IF EXISTS`);
					returnData.push({ json: { dropped: true, indexName: idxName } });
				} else if (operation === 'getIndexInfo') {
					const idxName = this.getNodeParameter('indexName', 0) as string;
					validateIdentifier(idxName, 'Index Name');
					const result = await session.run(
						"SHOW INDEXES WHERE name = $name RETURN name, state, populationPercent, labelsOrTypes, properties, options",
						{ name: idxName },
					);
					if (result.records.length === 0) {
						returnData.push({ json: { found: false, indexName: idxName } });
					} else {
						returnData.push({ json: { found: true, ...recordToJson(result.records[0]) } });
					}
				}
			}
		} catch (error) {
			if (error instanceof NodeOperationError) throw error;
			throw new NodeOperationError(this.getNode(), error as Error, {
				description: 'Check your Cypher query syntax and Neo4j connection.',
			});
		} finally {
			await session.close();
			await driver.close();
		}

		return [returnData];
	}
}

// ─── Vector Index Helper ──────────────────────────────────────────────────────

async function ensureVectorIndex(
	session: Session,
	indexName: string,
	nodeLabel: string,
	embProp: string,
	dim: number,
): Promise<void> {
	const existing = await session.run(
		"SHOW INDEXES WHERE type = 'VECTOR' AND name = $name RETURN options",
		{ name: indexName },
	);

	if (existing.records.length === 0) {
		// Create fresh
		await session.run(
			`CREATE VECTOR INDEX \`${indexName}\` IF NOT EXISTS
			 FOR (n:\`${nodeLabel}\`) ON (n.\`${embProp}\`)
			 OPTIONS { indexConfig: { \`vector.dimensions\`: $dim, \`vector.similarity_function\`: 'cosine' } }`,
			{ dim },
		);
		return;
	}

	// Check dimension mismatch
	const opts = existing.records[0].get('options') as IDataObject;
	const existingConfig = (opts?.indexConfig ?? {}) as IDataObject;
	const existingDim = toPlainValue(existingConfig['vector.dimensions']) as number;

	if (existingDim && existingDim !== dim) {
		// Create a suffixed index for this dimension
		const suffixedName = `${indexName}_${dim}`;
		validateIdentifier(suffixedName, 'Suffixed Index Name');
		await session.run(
			`CREATE VECTOR INDEX \`${suffixedName}\` IF NOT EXISTS
			 FOR (n:\`${nodeLabel}\`) ON (n.\`${embProp}\`)
			 OPTIONS { indexConfig: { \`vector.dimensions\`: $dim, \`vector.similarity_function\`: 'cosine' } }`,
			{ dim },
		);
	}
	// If same dimension — index is ready, do nothing
}
