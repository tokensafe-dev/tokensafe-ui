/**
 * Test helper: every metered call carries a handshake session (wire 1.11.0).
 * A batch shares one session across its entries, mirroring what a real client
 * does after its own handshake.
 */
export async function rpcCall(controller: { handleRpcPayload: (payload: any) => Promise<any> }, payload: any): Promise<any> {
  const issue = async (): Promise<string> => {
    const handshake = await controller.handleRpcPayload({ id: 'session', method: 'oumv/handshake', params: {} });
    return String(handshake?.body?.result?.sessionId ?? '');
  };
  const inject = (request: any, sessionId: string): any => {
    if (!request || typeof request !== 'object' || Array.isArray(request)) return request;
    if (request.method === 'oumv/handshake' || request.method === 'handshake' || request.method === 'oumv/disconnect') {
      return request;
    }
    const params = request.params && typeof request.params === 'object' ? { ...request.params } : {};
    if (!('sessionId' in params) && sessionId) params.sessionId = sessionId;
    return { ...request, params };
  };
  if (Array.isArray(payload)) {
    const sessionId = await issue();
    return controller.handleRpcPayload(payload.map((request) => inject(request, sessionId)));
  }
  const sessionId = await issue();
  return controller.handleRpcPayload(inject(payload, sessionId));
}
