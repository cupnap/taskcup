import {buildSchema, printSchema} from 'graphql';

export const schema = buildSchema(`
  type Query {
    project(id: ID, key: String): Project
    projects(first: Int = 20, after: String): ProjectConnection!
    issue(id: ID, key: String): Issue
    team(id: ID!): Team
    """Search visible issues with Task Query Language."""
    issues(q: String = "", first: Int = 20, after: String): IssueConnection!
    workGraph: WorkGraph!
  }

  type PageInfo {
    hasNextPage: Boolean!
    """Pass this opaque cursor to after when hasNextPage is true."""
    endCursor: String
  }

  type ProjectConnection { nodes: [Project!]!, pageInfo: PageInfo! }
  type IssueConnection { nodes: [Issue!]!, pageInfo: PageInfo! }
  type IssueLinkConnection { nodes: [IssueLink!]!, pageInfo: PageInfo! }
  type CommentConnection { nodes: [Comment!]!, pageInfo: PageInfo! }
  type DevelopmentConnection { nodes: [DevelopmentItem!]!, pageInfo: PageInfo! }

  type Project {
    id: ID!
    key: String!
    name: String!
    description: String!
    archived: Boolean!
    """Visible active issues, newest issue number first."""
    issues(first: Int = 20, after: String): IssueConnection!
  }

  type Issue {
    id: ID!
    key: String!
    title: String!
    description: String
    status: IssueStatus
    project: Project
    team: Team
    parent: Issue
    children(first: Int = 20, after: String): IssueConnection!
    links(first: Int = 20, after: String): IssueLinkConnection!
    comments(first: Int = 20, after: String): CommentConnection!
    development(kind: DevelopmentKind!, first: Int = 20, after: String): DevelopmentConnection
  }

  type Team {
    id: ID!
    name: String!
    description: String!
    issues(first: Int = 20, after: String): IssueConnection!
  }

  type IssueStatus { id: ID!, name: String!, category: String! }
  type IssueLink { id: ID!, type: String!, label: String, issue: Issue! }
  type Comment {
    id: ID!
    body: String!
    createdAt: String!
    editedAt: String
  }

  enum DevelopmentKind { BRANCH COMMIT PULL_REQUEST }
  type Repository { id: ID!, name: String!, provider: String! }
  type DevelopmentItem {
    id: ID!
    kind: DevelopmentKind!
    title: String!
    url: String
    repository: Repository!
  }

  type WorkGraph {
    """Lookup an ARI, e.g. ari:taskcup:issue/<uuid>. Comments and Git objects include the issue UUID before their own UUID."""
    node(id: ID!): GraphNode
    """Traverse one relationship kind at a time using independently paginated edges."""
    relationships(id: ID!, kind: RelationshipKind!, first: Int = 20, after: String): RelationshipConnection
  }
  enum NodeKind { PROJECT ISSUE TEAM COMMENT BRANCH COMMIT PULL_REQUEST }
  enum RelationshipKind { PROJECT ISSUE TEAM PARENT CHILD LINK COMMENT BRANCH COMMIT PULL_REQUEST }
  type GraphNode {
    id: ID!
    kind: NodeKind!
    title: String!
    issue: Issue
    project: Project
    team: Team
    comment: Comment
    development: DevelopmentItem
  }
  type Relationship { kind: RelationshipKind!, label: String, target: GraphNode! }
  type RelationshipConnection { nodes: [Relationship!]!, pageInfo: PageInfo! }
`);
export const schemaText=printSchema(schema);
