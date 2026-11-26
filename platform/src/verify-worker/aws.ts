import { createHash, createHmac } from 'node:crypto';

/** A cloud that has machines. EC2 is below; another one implements this. */
export interface Provider {
  /** Our machines that run or are about to. */
  list(): Promise<Machine[]>;
  /** Starts a machine that runs `userData` as root and is gone when it shuts down. */
  start(type: string, nodeId: string, userData: string): Promise<string>;
  terminate(instanceId: string): Promise<void>;
}

export interface Machine {
  instanceId: string;
  /** Which node it was started for. */
  nodeId: string | null;
}

export interface AwsConfig {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  subnetId: string;
  securityGroupId: string;
  imageId: string;
  /** `dev` or `prod`: machines of the other are never seen or touched. */
  environment: string;
  diskGb: number;
}

/** EC2's query API, signed by hand: the SDK is larger than this Worker. */
export function ec2(config: AwsConfig, fetcher: typeof fetch = fetch): Provider {
  const call = async (params: Record<string, string>): Promise<string> => {
    const body = new URLSearchParams({ Version: '2016-11-15', ...params }).toString();
    const host = `ec2.${config.region}.amazonaws.com`;
    const res = await fetcher(`https://${host}/`, { method: 'POST', headers: sign(config, host, body), body });
    const text = await res.text();
    if (!res.ok) {
      // Never the request: it holds a node's token.
      throw new Error(`ec2 ${params.Action}: ${res.status} ${/<Code>([^<]{1,80})/.exec(text)?.[1] ?? ''}`);
    }
    return text;
  };
  return {
    async list() {
      const machines: Machine[] = [];
      let next: string | undefined;
      do {
        const text = await call({
          Action: 'DescribeInstances',
          'Filter.1.Name': 'tag:proofexchange-pool',
          'Filter.1.Value.1': config.environment,
          'Filter.2.Name': 'instance-state-name',
          'Filter.2.Value.1': 'pending',
          'Filter.2.Value.2': 'running',
          ...(next ? { NextToken: next } : {}),
        });
        for (const part of text.split('<instanceId>').slice(1)) {
          const nodeId = /<key>proofexchange-node<\/key>\s*<value>([^<]+)</.exec(part)?.[1] ?? null;
          machines.push({ instanceId: part.slice(0, part.indexOf('<')), nodeId });
        }
        next = /<nextToken>([^<]+)</.exec(text)?.[1];
      } while (next);
      return machines;
    },
    async start(type, nodeId, userData) {
      const text = await call({
        Action: 'RunInstances',
        // The same node is never started twice, also when an answer got lost.
        ClientToken: nodeId,
        ImageId: config.imageId,
        InstanceType: type,
        MinCount: '1',
        MaxCount: '1',
        SubnetId: config.subnetId,
        'SecurityGroupId.1': config.securityGroupId,
        'MetadataOptions.HttpTokens': 'required',
        'MetadataOptions.HttpPutResponseHopLimit': '1',
        InstanceInitiatedShutdownBehavior: 'terminate',
        'BlockDeviceMapping.1.DeviceName': '/dev/sda1',
        'BlockDeviceMapping.1.Ebs.VolumeSize': String(config.diskGb),
        'BlockDeviceMapping.1.Ebs.VolumeType': 'gp3',
        'BlockDeviceMapping.1.Ebs.DeleteOnTermination': 'true',
        'TagSpecification.1.ResourceType': 'instance',
        'TagSpecification.1.Tag.1.Key': 'proofexchange-pool',
        'TagSpecification.1.Tag.1.Value': config.environment,
        'TagSpecification.1.Tag.2.Key': 'proofexchange-node',
        'TagSpecification.1.Tag.2.Value': nodeId,
        UserData: Buffer.from(userData).toString('base64'),
      });
      const id = /<instanceId>([^<]+)</.exec(text)?.[1];
      if (!id) throw new Error('ec2 RunInstances: no instance');
      return id;
    },
    async terminate(instanceId) {
      await call({ Action: 'TerminateInstances', 'InstanceId.1': instanceId });
    },
  };
}

/** SigV4 for a form POST. */
export function sign(config: AwsConfig, host: string, body: string, now: Date = new Date()): Record<string, string> {
  const stamp = now.toISOString().replace(/[-:]|\.\d+/g, '');
  const day = stamp.slice(0, 8);
  const scope = `${day}/${config.region}/ec2/aws4_request`;
  const type = 'application/x-www-form-urlencoded; charset=utf-8';
  const sha = (s: string) => createHash('sha256').update(s).digest('hex');
  const canonical = [
    'POST',
    '/',
    '',
    `content-type:${type}`,
    `host:${host}`,
    `x-amz-date:${stamp}`,
    '',
    'content-type;host;x-amz-date',
    sha(body),
  ].join('\n');
  const hmac = (k: string | Buffer, d: string) => createHmac('sha256', k).update(d).digest();
  const key = hmac(hmac(hmac(hmac(`AWS4${config.secretAccessKey}`, day), config.region), 'ec2'), 'aws4_request');
  const signature = createHmac('sha256', key)
    .update(['AWS4-HMAC-SHA256', stamp, scope, sha(canonical)].join('\n'))
    .digest('hex');
  return {
    'content-type': type,
    'x-amz-date': stamp,
    authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=content-type;host;x-amz-date, Signature=${signature}`,
  };
}
