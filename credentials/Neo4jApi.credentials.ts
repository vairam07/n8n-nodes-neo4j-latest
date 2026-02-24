import { ICredentialType, INodeProperties } from 'n8n-workflow';

export class Neo4jApi implements ICredentialType {
	name = 'neo4jApi';
	displayName = 'Neo4j API';
	documentationUrl = 'https://neo4j.com/docs/';
	properties: INodeProperties[] = [
		{
			displayName: 'Connection URI',
			name: 'host',
			type: 'string',
			default: 'neo4j://localhost:7687',
			placeholder: 'neo4j://localhost:7687 or neo4j+s://xxxx.databases.neo4j.io',
			description: 'Neo4j connection string including protocol',
		},
		{
			displayName: 'Username',
			name: 'username',
			type: 'string',
			default: 'neo4j',
		},
		{
			displayName: 'Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			default: '',
		},
		{
			displayName: 'Database',
			name: 'database',
			type: 'string',
			default: 'neo4j',
			description: 'Name of the database to connect to (default: neo4j)',
		},
	];
}
