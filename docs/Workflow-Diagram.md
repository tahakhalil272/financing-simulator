# Workflow Diagram

The diagram shows the shared posting boundary, a monthly close/reopen cycle, and how investment and tax reporting use the ledger.

```mermaid
flowchart TD
    Actor[Owner or household member] --> Auth[Authenticate and authorize role]
    Auth --> Route[Validate request at API route]
    Route --> Service[Domain service]
    Service --> Open{Target month closed?}
    Open -- yes --> Reject[Return PERIOD_CLOSED]
    Open -- no --> Tx[BEGIN IMMEDIATE]
    Tx --> Rows[Insert transaction and ledger rows]
    Rows --> Check{Debits equal credits?}
    Check -- no --> Rollback[Rollback and return clear error]
    Check -- yes --> Post[Mark transaction posted]
    Post --> Audit[Write mutation audit event]
    Audit --> Persist[Commit ledger, domain state and audit]

    Owner[Account owner] --> Statement[Generate monthly statements]
    Statement --> Balanced{Trial balance balanced?}
    Balanced -- no --> Refuse[Refuse close]
    Balanced -- yes --> Close[Persist month closure and audit]
    Close --> Block[Block later postings in that month]
    Block --> Reopen[Owner submits reopen reason]
    Reopen --> RemoveClose[Remove closure and audit reason]
    RemoveClose --> Open

    Persist --> Investment[Investment purchase or sale]
    Investment --> Snapshot[Persist price/sale snapshot]
    Snapshot --> LedgerView[Investment and statement views]
    Persist --> Category[Optional ledger category]
    Category --> TaxMap[Owner maps category to tax bucket]
    TaxMap --> TaxSummary[Read-only currency-separated tax summary]

    Auditor[Auditor] --> ReadOnly[Read-only statements, ledger, audit, reports]
    ReadOnly --> Statement
    ReadOnly --> TaxSummary
```

### Close/reopen contract

Closing is owner-only and requires a balanced cumulative trial balance. The closure is stored transactionally with an audit event and blocks backdated postings through the shared ledger posting path. Reopening is owner-only, requires a reason, removes the closure, and writes the previous closure and reason to the audit log.
