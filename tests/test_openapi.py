def test_health_endpoint(client) -> None:
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_openapi_documents_bearer_authentication(client) -> None:
    schema = client.get("/openapi.json").json()

    assert schema["info"]["title"] == "RelayNote API"
    assert schema["info"]["version"] == "0.6.0"
    security_scheme = schema["components"]["securitySchemes"]["OAuth2PasswordBearer"]
    assert security_scheme["flows"]["password"]["tokenUrl"] == "/api/v1/auth/login"
    assert schema["paths"]["/api/v1/notes"]["get"]["security"]
    assert schema["paths"]["/api/v1/sync/bootstrap"]["get"]["security"]
    assert schema["paths"]["/api/v1/sync/changes"]["get"]["security"]
    push_operation = schema["paths"]["/api/v1/sync/push"]["post"]
    assert push_operation["security"]
    assert {"409", "422"}.issubset(push_operation["responses"])
    pull_schema = schema["components"]["schemas"]["PullResponse"]
    assert {"changes", "next_sequence", "snapshot_sequence", "has_more"}.issubset(
        pull_schema["properties"]
    )
    push_request = schema["components"]["schemas"]["PushRequest"]
    operations = push_request["properties"]["operations"]
    assert operations["minItems"] == 1
    assert operations["maxItems"] == 50
    assert operations["items"]["discriminator"]["propertyName"] == "type"
    assert len(operations["items"]["oneOf"]) == 3
    push_result = schema["components"]["schemas"]["PushOperationResult"]
    assert {
        "operation_id",
        "outcome",
        "note_version",
        "sync_sequence",
        "replayed",
    }.issubset(push_result["properties"])
