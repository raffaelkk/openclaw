import { Duration, Size, Stack, StackProps, CfnOutput, RemovalPolicy } from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import { Construct } from "constructs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export class SlcalwLambdaStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const functionName = this.node.tryGetContext("functionName") || "slcalw-agent";
    const memoryTableName = this.node.tryGetContext("memoryTableName") || "slcalw-agent-memory";
    const heartbeatMinutes = Number(this.node.tryGetContext("heartbeatMinutes") || 10);
    const memorySizeMb = Number(this.node.tryGetContext("memorySizeMb") || 1024);
    const ephemeralStorageMb = Number(this.node.tryGetContext("ephemeralStorageMb") || 2048);
    const timeoutSeconds = Number(this.node.tryGetContext("timeoutSeconds") || 300);

    const kimiApiKeySsmParam = String(this.node.tryGetContext("kimiApiKeySsmParam") || "").trim();
    const telegramBotTokenSsmParam = String(
      this.node.tryGetContext("telegramBotTokenSsmParam") || "",
    ).trim();
    const telegramUserIds = String(this.node.tryGetContext("telegramUserIds") || "").trim();
    const heartbeatChatId = String(this.node.tryGetContext("heartbeatChatId") || "").trim();
    const clawBotSsmPrefix = String(
      this.node.tryGetContext("clawBotSsmPrefix") || "/experiments/claw/bot/",
    ).trim();

    const __filename = fileURLToPath(import.meta.url);
    const __dirname = path.dirname(__filename);

    const table = new dynamodb.Table(this, "MemoryTable", {
      tableName: memoryTableName,
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      removalPolicy: RemovalPolicy.RETAIN,
    });

    const dockerDir = path.resolve(__dirname, "..", "..");
    const fn = new lambda.DockerImageFunction(this, "AgentFunction", {
      functionName,
      code: lambda.DockerImageCode.fromImageAsset(dockerDir, {
        exclude: ["infra/cdk.out/**", "infra/node_modules/**", ".tmp-build/**", "node_modules/**"],
      }),
      architecture: lambda.Architecture.X86_64,
      timeout: Duration.seconds(timeoutSeconds),
      memorySize: memorySizeMb,
      ephemeralStorageSize: Size.mebibytes(ephemeralStorageMb),
      environment: {
        OPENCLAW_MEMORY_TABLE: table.tableName,
        OPENCLAW_HEARTBEAT_PROMPT: "Heartbeat check. Only reply if there is something important.",
        TELEGRAM_USER_IDS: telegramUserIds,
        OPENCLAW_HEARTBEAT_CHAT_ID: heartbeatChatId,
        KIMI_API_KEY_SSM_PARAM: kimiApiKeySsmParam,
        TELEGRAM_BOT_TOKEN_SSM_PARAM: telegramBotTokenSsmParam,
        ALLOW_EXEC: "1",
      },
    });

    table.grantReadWriteData(fn);

    const ssmArns: string[] = [];
    if (kimiApiKeySsmParam) {
      ssmArns.push(`arn:aws:ssm:${this.region}:${this.account}:parameter${kimiApiKeySsmParam}`);
    }
    if (telegramBotTokenSsmParam) {
      ssmArns.push(
        `arn:aws:ssm:${this.region}:${this.account}:parameter${telegramBotTokenSsmParam}`,
      );
    }
    if (ssmArns.length > 0) {
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["ssm:GetParameter"],
          resources: ssmArns,
        }),
      );
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["kms:Decrypt"],
          resources: ["*"],
        }),
      );
    }
    if (clawBotSsmPrefix) {
      const normalizedPrefix = clawBotSsmPrefix.endsWith("/")
        ? `${clawBotSsmPrefix}*`
        : `${clawBotSsmPrefix}/*`;
      fn.addToRolePolicy(
        new iam.PolicyStatement({
          actions: ["ssm:GetParameter", "ssm:GetParameters", "ssm:GetParametersByPath"],
          resources: [`arn:aws:ssm:*:${this.account}:parameter${normalizedPrefix}`],
        }),
      );
    }
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["lambda:InvokeFunction"],
        resources: [
          `arn:${this.partition}:lambda:${this.region}:${this.account}:function:${functionName}`,
        ],
      }),
    );

    const functionUrl = fn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.NONE });

    new lambda.CfnPermission(this, "PublicInvokeFunctionPermission", {
      action: "lambda:InvokeFunction",
      functionName: fn.functionName,
      principal: "*",
      invokedViaFunctionUrl: true,
    });

    const heartbeatRule = new events.Rule(this, "HeartbeatRule", {
      description: "Runs heartbeat checks for slcalw agent",
      schedule: events.Schedule.rate(Duration.minutes(heartbeatMinutes)),
    });
    heartbeatRule.addTarget(
      new targets.LambdaFunction(fn, {
        event: events.RuleTargetInput.fromObject({ heartbeat: true }),
      }),
    );

    new CfnOutput(this, "FunctionName", { value: fn.functionName });
    new CfnOutput(this, "FunctionUrl", { value: functionUrl.url });
    new CfnOutput(this, "MemoryTableName", { value: table.tableName });
    new CfnOutput(this, "HeartbeatRuleName", { value: heartbeatRule.ruleName });
  }
}
